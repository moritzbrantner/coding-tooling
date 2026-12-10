/**
 * Test preload: give every `bun test` process its own temporary root and remove it on exit, so
 * fixtures that tests (or the CLIs they spawn) forget to clean up cannot accumulate in the shared
 * system temp directory. Roots left by killed runs are swept when their process is gone.
 */
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runs = join(realpathSync(tmpdir()), "coding-tooling-test-runs");
mkdirSync(runs, { recursive: true });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

for (const name of readdirSync(runs)) {
  const pid = Number(/^run-(\d+)-/.exec(name)?.[1]);
  if (Number.isInteger(pid) && pid !== process.pid && !alive(pid)) {
    rmSync(join(runs, name), { recursive: true, force: true });
  }
}

const root = mkdtempSync(join(runs, `run-${process.pid}-`));
process.env.TMPDIR = root;
process.env.TMP = root;
process.env.TEMP = root;
// bun test does not emit process "exit" to preloads; a preload-level afterAll runs once after all
// test files. The exit hook still covers other runners, and the sweep above covers killed runs.
function cleanup(): void {
  rmSync(root, { recursive: true, force: true });
}
afterAll(cleanup);
process.on("exit", cleanup);
