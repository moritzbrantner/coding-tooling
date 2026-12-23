import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/**
 * Canonical identity of a Git repository URL for grouping and duplicate checks. Trailing
 * slashes are stripped before and after the `.git` suffix so `repo.git/`, `repo/` and `repo`
 * name the same repository.
 */
export function canonicalGitRepository(git: string): string {
  return git
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export type CommandResult = {
  command: string[];
  status: number;
  stdout: string;
  stderr: string;
  error?: string;
  errorCode?: string;
  signal?: string;
};

/** The default of 1 MiB kills verbose but successful checks and long Git listings. */
const commandMaxBuffer = 256 * 1024 * 1024;

export function runCommand(
  command: string,
  args: string[] = [],
  cwd = process.cwd(),
  inherit = false,
): CommandResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
    shell: false,
    maxBuffer: commandMaxBuffer,
  });
  const signal = result.signal ?? undefined;
  const error =
    result.error?.message ?? (signal ? `Process terminated by signal ${signal}` : undefined);
  let errorCode: string | undefined;
  if (result.error && "code" in result.error && typeof result.error.code === "string") {
    errorCode = result.error.code;
  }

  return {
    command: [command, ...args],
    // A successfully completed synchronous child always has a numeric exit status.
    // Null means it did not complete normally (for example, it was terminated by
    // a signal). Never translate that absence into a successful validation result.
    status: result.status ?? 127,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    error,
    errorCode,
    signal,
  };
}

export function commandAvailable(command: string): boolean {
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    stdio: "pipe",
    shell: false,
  });
  return !result.error;
}

export function repositoryRoot(cwd = process.cwd()): string {
  const result = runCommand("git", ["rev-parse", "--show-toplevel"], cwd);
  return result.status === 0 ? result.stdout.trim() : resolve(cwd);
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const ignoredDirectories = new Set([
  ".cache",
  ".artifacts",
  ".asset-tooling",
  ".git",
  ".next",
  ".tooling",
  "bin",
  "build",
  "dist",
  "fixtures",
  "node_modules",
  "obj",
  "target",
]);

export function walkFiles(
  root: string,
  maxDepth = 3,
  options: {
    includeIgnoredDirectories?: readonly string[];
    onTruncatedDirectory?: (path: string) => void;
  } = {},
): string[] {
  const files: string[] = [];
  const includedIgnoredDirectories = new Set(options.includeIgnoredDirectories ?? []);

  function walk(current: string, depth: number): void {
    if (depth > maxDepth) {
      options.onTruncatedDirectory?.(current);
      return;
    }

    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name) || includedIgnoredDirectories.has(entry.name)) {
          walk(fullPath, depth + 1);
        }
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        // Never recurse through symlinks. Returning the entry lets callers either
        // validate its resolved target or treat it as unexpected managed drift.
        files.push(fullPath);
      }
    }
  }

  walk(root, 0);
  return files;
}

export function relativePosix(root: string, path: string): string {
  const value = relative(root, path);
  if (!value) {
    return ".";
  }
  return value.split(sep).join("/");
}

export function pathName(path: string): string {
  return basename(path) || basename(dirname(path));
}

export function findNearestFile(start: string, root: string, names: string[]): string | undefined {
  let current = resolve(start);
  const boundary = resolve(root);

  while (true) {
    for (const name of names) {
      const candidate = join(current, name);
      if (existsSync(candidate)) {
        return candidate;
      }
    }

    if (current === boundary) {
      return undefined;
    }
    const parent = dirname(current);
    if (parent === current || !parent.startsWith(boundary)) {
      return undefined;
    }
    current = parent;
  }
}
