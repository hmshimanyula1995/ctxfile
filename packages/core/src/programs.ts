import { accessSync, constants, lstatSync, readlinkSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWithin, realPath } from "./paths.js";

/** Finds the user's own programs, and never one that comes with a project. */

export function isProgram(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The home folder, or one around it, is the user's own and no project that somebody handed over. */
const holdsHome = (root: string): boolean => isWithin(os.homedir(), root);

const MAX_LINKS = 40;

/**
 * Whether the way to this program leads through the project at any point, also
 * by a link to a file or folder: whoever wrote the project could swap it.
 * Goes step by step, because the place it ends at doesn't tell.
 */
export function comesWith(program: string, root: string): boolean {
  if (holdsHome(root)) return false;
  const home = realPath(root);
  const steps = (file: string): string[] => file.slice(path.parse(file).root.length).split(/[\\/]/).filter((name) => name !== "" && name !== ".");
  let place = path.parse(program).root;
  const ahead = steps(program);
  for (let links = 0; ahead.length > 0; ) {
    const next = path.join(place, ahead.shift()!); // ".." goes up from where the links led
    if (isWithin(next, home)) return true;
    if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
      place = next;
      continue;
    }
    if ((links += 1) > MAX_LINKS) return true;
    const target = readlinkSync(next);
    if (path.isAbsolute(target)) place = path.parse(target).root;
    ahead.unshift(...steps(target));
  }
  return false;
}

/** npm puts these folders of the project, and of the folders around it, on the PATH of what it starts. */
function isPackageFolder(dir: string, root: string): boolean {
  return /[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir) && isWithin(root, path.resolve(dir, "..", "..")) && !holdsHome(root);
}

const folders = (env: NodeJS.ProcessEnv): string[] => (env.PATH ?? env.Path ?? "").split(path.delimiter).filter((dir) => dir !== "");

/**
 * The environment for a program that runs in the project, without the ways in which one of the project could
 * take the place of another: its packages on the PATH and, on Windows, the folder a program starts in.
 */
export function safeEnvironment(root: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { PATH: _upper, Path: _windows, ...rest } = env;
  const kept = folders(env).filter((dir) => path.isAbsolute(dir) && !isPackageFolder(dir, root) && !comesWith(dir, root));
  return { ...rest, PATH: kept.join(path.delimiter), ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}) };
}

interface FindOptions {
  env?: NodeJS.ProcessEnv;
  /** Endings to try on Windows, in this order. */
  endings?: readonly string[];
}

/** The first of these programs on the PATH, by its full path; "inProject" when there are only ones that come with the project. */
export function findProgram(names: readonly string[], root: string, { env = process.env, endings = [".exe", ""] }: FindOptions = {}): { file: string | null; inProject: boolean } {
  const suffixes = process.platform === "win32" ? endings : [""];
  let inProject = false;
  for (const name of names) {
    for (const dir of folders(env)) {
      for (const suffix of suffixes) {
        const file = path.resolve(dir, name + suffix);
        if (!isProgram(file)) continue;
        if (!isPackageFolder(dir, root) && !comesWith(file, root)) return { file, inProject: false };
        inProject = true;
      }
    }
  }
  return { file: null, inProject };
}
