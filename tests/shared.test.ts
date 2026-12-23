import { expect, test } from "bun:test";

import { runCommand } from "../src/shared.ts";

test("a successful command that prints more than 1 MiB is not reported as killed", () => {
  const bytes = 3 * 1024 * 1024;
  const result = runCommand(process.execPath, [
    "-e",
    `require("node:fs").writeFileSync(1, "a".repeat(${bytes}))`,
  ]);

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toHaveLength(bytes);
});
