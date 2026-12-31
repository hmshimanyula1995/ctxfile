import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { UserError } from "../user-error.js";

function setMode(file: string, mode: number): void {
  try {
    chmodSync(file, mode);
  } catch {
    // Someone else's, or a file system without rights.
  }
}

/** Makes a folder for ctxfile's data that only this user can look into. Of the ones that are there, only ~/.ctxfile is sure to be ctxfile's own. */
export function makeDataFolder(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(path.dirname(dir), { recursive: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else if (isOwnFolder(dir) && lstatSync(dir).isDirectory()) setMode(dir, 0o700);
}

const isOwnFolder = (dir: string): boolean => dir === path.join(os.homedir(), ".ctxfile");

/** Whether a file is there. One of a project could lead to any other of the user, by a link; in ~/.ctxfile only they can have made one. */
function isThere(file: string): boolean {
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (!found) return false;
  if (found.isFile()) setMode(file, 0o600);
  else if (!found.isSymbolicLink() || !isOwnFolder(path.dirname(file))) throw new UserError(`${file} is a link or a folder, and ctxfile keeps its data only in files of its own. Move it away, then try again`);
  return true;
}

/** Opens a database that only this user can read, also when an earlier version left it open to others. */
export function openDatabase(file: string, options?: Database.Options): Database.Database {
  if (file === ":memory:") return new Database(file, options);
  makeDataFolder(path.dirname(file));
  // SQLite gives the files next to it the same rights.
  const [isOld] = [file, `${file}-wal`, `${file}-shm`].map(isThere);
  if (!isOld) closeSync(openSync(file, "a", 0o600));
  return new Database(file, options);
}

/** Reads something from a database without changing anything. A folder of ctxfile may be used for something else by now, with a
    file of the same name. */
export function lookInto<T>(file: string, look: (db: Database.Database, columns: (table: string) => string[]) => T): T {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return look(db, (table) => (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map(({ name }) => name));
  } finally {
    db.close();
  }
}

/**
 * Prepares a connection for a store and creates or upgrades its tables. No
 * other program can do so at the same time: AI tools often start together, and
 * each looks at which columns there are before it adds what is missing.
 */
export function setUp<T>(db: Database.Database, work: () => T): T {
  // SQLite's own lower() knows only A to Z. Titles are compared the way their
  // place in the vault is made, or "Über" and "über" would be two threads here
  // and one there. The index keeps lower(), which older builds can use too.
  db.function("folded", { deterministic: true }, (text: unknown) => (typeof text === "string" ? text.toLowerCase() : null));
  return db.transaction(work).immediate();
}
