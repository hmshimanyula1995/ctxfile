import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { accesses, agentIDs } from "../../shared/voice.js";
import { overlap } from "../protection.js";

const going = z.object({
  lead: z.enum(agentIDs),
  agents: z.array(z.enum(agentIDs)).min(1),
  kind: z.enum(["solo", "team"]),
  access: z.enum(accesses),
  root: z.string().optional(),
  thread: z.string().optional(),
  /** Redacted and short, just enough to recognize it. */
  task: z.string().max(400),
  startedAt: z.number(),
  /** Whether files were being changed at that moment. */
  changing: z.boolean(),
});
/** Work that was going on when its station was last heard of. */
export type Going = z.infer<typeof going>;

const note = z.object({
  /** When the computer started. After a restart the same process number means nothing. */
  boot: z.number(),
  changing: z.array(z.object({ root: z.string(), since: z.number() })),
  jobs: z.array(going),
});
type Note = z.infer<typeof note>;

const boot = () => Date.now() - uptime() * 1000;
/** A little longer than an agent's longest turn, with the copies for undo before it and the comparison after it. */
const LONGEST = 20 * 60_000;
const OLD = 3 * 24 * 3_600_000;

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/**
 * A small note on disk about what this station's agents are doing. It outlives a crash, so the next
 * station can say what was cut off, and it keeps two stations from changing one project at once.
 */
export class WorkLog {
  private last = "";

  constructor(
    private readonly folder: string,
    private readonly id = process.pid,
  ) {}

  save(current: Omit<Note, "boot">) {
    const text = current.jobs.length || current.changing.length ? JSON.stringify(current) : "";
    if (text === this.last) return;
    this.last = text;
    const file = this.id + ".json";
    this.write(file, text ? { boot: boot(), ...current } : undefined);
  }

  private write(file: string, content: Note | undefined) {
    const path = join(this.folder, file);
    try {
      if (!content) return rmSync(path, { force: true });
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      // Written whole or not at all, since another station may be reading it.
      const draft = path + "." + process.pid + ".new";
      writeFileSync(draft, JSON.stringify(content), { mode: 0o600 });
      renameSync(draft, path);
    } catch {
      console.error("Work can’t be noted down");
    }
  }

  private read(file: string): Note | undefined {
    try {
      return note.safeParse(JSON.parse(readFileSync(join(this.folder, file), "utf8"))).data;
    } catch {
      return undefined;
    }
  }

  private others(): { file: string; pid: number }[] {
    return readdirSync(this.folder).flatMap((file) => {
      const pid = Number(/^(\d+)\.json$/.exec(file)?.[1]);
      return pid && pid !== this.id ? [{ file, pid }] : [];
    });
  }

  private current(pid: number, found: Note | undefined): boolean {
    return !!found && Math.abs(found.boot - boot()) < 120_000 && running(pid);
  }

  /**
   * Takes a project for a typed chat, which works in steps that are programs of their own. The app that starts them
   * stands for all of them, so `id` is the app's. "busy" when someone else is changing files there, and "unknown" when
   * it can't be noted, so that nobody else would hear about it.
   */
  claim(root: string): "taken" | "busy" | "unknown" {
    // Others hear about it before this looks for them, as with stations.
    this.write(this.id + ".json", { boot: boot(), changing: [{ root, since: Date.now() }], jobs: [] });
    if (!this.holds(root)) return "unknown";
    if (!this.elsewhere(root)) return "taken";
    this.release();
    return "busy";
  }
  /** A typed chat can ask its helpers for longer than one agent may take, before the lead begins to change files. */
  renew() {
    const found = this.read(this.id + ".json");
    if (found?.changing.length) this.write(this.id + ".json", { ...found, changing: found.changing.map((item) => ({ ...item, since: Date.now() })) });
  }
  release() {
    this.write(this.id + ".json", undefined);
  }
  /** Whether it is noted, for everyone to see, that files in this project are being changed from here. */
  holds(root: string): boolean {
    return !!this.read(this.id + ".json")?.changing.some((item) => overlap(item.root, root));
  }

  /** Whether someone else on this computer is changing files in this project right now. */
  elsewhere(root: string): boolean {
    try {
      return this.others().some(({ file, pid }) => {
        const found = this.read(file);
        return this.current(pid, found) && !!found?.changing.some((item) => Date.now() - item.since < LONGEST && overlap(item.root, root));
      });
    } catch (error) {
      // Without the folder nobody noted anything yet. When it can't be looked into, somebody may have.
      return !(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"));
    }
  }

  /** What stations that are gone left unfinished. Each is only ever told once, and stays for later when it isn't `ours`. */
  lost(ours: (job: Going) => boolean = () => true): Going[] {
    let others: { file: string; pid: number }[] = [];
    try {
      others = this.others();
    } catch {
      // There is nothing to tell.
    }
    return others.flatMap(({ file, pid }) => {
      const found = this.read(file);
      if (this.current(pid, found)) return [];
      const mine = join(this.folder, file + "." + this.id);
      try {
        // Of two stations starting at once, only one gets to move it.
        renameSync(join(this.folder, file), mine);
        rmSync(mine);
      } catch {
        return [];
      }
      const jobs = found?.jobs.filter((job) => Date.now() - job.startedAt < OLD) ?? [];
      const others = jobs.filter((job) => !ours(job));
      if (found && others.length) this.write(file, { ...found, changing: [], jobs: others });
      return jobs.filter(ours);
    });
  }
}
