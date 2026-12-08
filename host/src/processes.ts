import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

export interface Running {
  pid: number;
  ppid: number;
  args: string;
}

// Undefined when the list cannot be read.
export type ListProcesses = () => Running[] | undefined;

// Slim Linux images have no `ps`, so Linux reads `/proc` itself.
function fromProc(): Running[] | undefined {
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return undefined;
  }
  return pids.flatMap((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command's name, in parentheses, can hold spaces and parentheses.
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .replace(/\0$/, "")
        .replaceAll("\0", " ");
      return [{ pid: Number(pid), ppid, args }];
    } catch {
      // It exited while the list was read.
      return [];
    }
  });
}

function fromPs(): Running[] | undefined {
  let text: string;
  try {
    text = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
  return text.split("\n").flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    return found === null
      ? []
      : [
          {
            pid: Number(found[1]),
            ppid: Number(found[2]),
            args: found[3] ?? "",
          },
        ];
  });
}

export const listProcesses: ListProcesses = () =>
  process.platform === "linux" ? fromProc() : fromPs();

// A process started from the folder names it on its command line, as a connector does; the host's own `run` holds `run.lock` instead. This process and those that started it are not counted.
export function folderUsers(
  root: string,
  running: Running[],
  self: number = process.pid,
): Running[] {
  const parents = new Map(running.map((one) => [one.pid, one.ppid]));
  const mine = new Set<number>();
  for (
    let pid: number | undefined = self;
    pid !== undefined && pid > 0 && !mine.has(pid);
    pid = parents.get(pid)
  )
    mine.add(pid);
  const folders = [resolve(root)];
  try {
    folders.push(realpathSync(root));
  } catch {
    // Gone already: nothing runs from it.
  }
  // Paths hold spaces, so the folder is found within the whole command line.
  return running.filter(
    (one) =>
      !mine.has(one.pid) &&
      folders.some(
        (folder) =>
          one.args.includes(`${folder}${sep}`) ||
          one.args === folder ||
          one.args.endsWith(` ${folder}`),
      ),
  );
}
