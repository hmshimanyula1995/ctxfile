import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";

const skipped = /^\.|^(node_modules|dist|build|out|target|vendor|Pods|DerivedData)$/;

/** A folder nobody may open doesn't keep the agent from the rest, unless it is the project itself. */
function listed(path: string, whole: boolean): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (whole) throw error;
    return [];
  }
}
/** File names only. Some agents have no way to list a folder, and it saves the others a step. */
export function outline(root: string, limit = 300): string[] {
  const found: string[] = [];
  const folders = [""];
  for (let folder = folders.shift(); folder !== undefined && found.length < limit; folder = folders.shift()) {
    for (const entry of listed(join(root, folder), folder === "")) {
      if (skipped.test(entry.name)) continue;
      const path = folder ? folder + "/" + entry.name : entry.name;
      if (entry.isDirectory()) folders.push(path);
      else if (entry.isFile()) found.push(path);
    }
  }
  return found.slice(0, limit);
}
