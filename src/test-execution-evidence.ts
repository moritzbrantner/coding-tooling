import { existsSync } from "node:fs";
import { join } from "node:path";

import type { Capability } from "./model.ts";
import { readJson } from "./shared.ts";

export type NativeTestRunner = "bun" | "vitest";
export type TestExecutionEvidenceStatus = "available" | "unsupported" | "incomplete";

export type TestExecutionEvidence = {
  schemaVersion: 1;
  status: TestExecutionEvidenceStatus;
  runner: NativeTestRunner | null;
  script: string | null;
  executedCases: number | null;
  executedFiles: number | null;
  passedCases: number | null;
  failedCases: number | null;
  skippedCases: number | null;
  todoCases: number | null;
  reason: string;
};

type PackageManifest = {
  scripts?: Record<string, string>;
};

export type TestRunnerResolution = {
  runner: NativeTestRunner | null;
  script: string | null;
  command: string[] | null;
  reason: string;
};

export type TestExecutionInput = {
  cwd: string;
  capability: Capability;
  command: string[];
  stdout: string;
  stderr: string;
};

const ansiEscapePattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function isTestCapability(capability: Capability): boolean {
  return capability === "test" || capability.startsWith("test:");
}

function packageScriptName(command: readonly string[]): string | undefined {
  if (command.length < 3) {
    return undefined;
  }
  if ((command[0] === "bun" || command[0] === "npm") && command[1] === "run") {
    return command[2];
  }
  return undefined;
}

function directRunner(command: string): NativeTestRunner | undefined {
  const value = command.trim();
  if (/^bun\s+test(?:\s|$)/.test(value)) {
    return "bun";
  }
  if (/^(?:bunx\s+|npx\s+)?vitest(?:\s+run)?(?:\s|$)/.test(value)) {
    return "vitest";
  }
  return undefined;
}

function simpleCommandTokens(command: string): string[] | null {
  const value = command.trim();
  if (!value || /["'`$;&|<>\\\r\n]/.test(value)) {
    return null;
  }
  const tokens = value.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : null;
}

type PackageScriptWrapper = {
  script: string;
  forwardsArguments: boolean;
};

function wrapperScript(command: string): PackageScriptWrapper | undefined {
  const match = /^(?:bun|npm)\s+run\s+([A-Za-z0-9:_-]+)(\s+--(?:\s+.*)?)?$/.exec(command.trim());
  if (!match) {
    return undefined;
  }
  return { script: match[1]!, forwardsArguments: Boolean(match[2]) };
}

function resolveScriptRunner(
  scripts: Record<string, string>,
  script: string,
  seen = new Set<string>(),
): TestRunnerResolution {
  if (seen.has(script)) {
    return { runner: null, script, command: null, reason: "package-script-cycle" };
  }
  const command = scripts[script];
  if (typeof command !== "string" || !command.trim()) {
    return { runner: null, script, command: null, reason: "package-script-missing" };
  }

  const runner = directRunner(command);
  if (runner) {
    return {
      runner,
      script,
      command: simpleCommandTokens(command),
      reason: "native-runner-resolved",
    };
  }

  const wrapped = wrapperScript(command);
  if (!wrapped) {
    return { runner: null, script, command: null, reason: "package-script-runner-unrecognized" };
  }
  const nextSeen = new Set(seen);
  nextSeen.add(script);
  const resolved = resolveScriptRunner(scripts, wrapped.script, nextSeen);
  if (wrapped.forwardsArguments && resolved.runner) {
    return {
      ...resolved,
      command: null,
      reason: "package-script-forwarded-arguments-unresolved",
    };
  }
  return resolved;
}

export function resolveTestRunner(cwd: string, command: readonly string[]): TestRunnerResolution {
  if (command[0] === "bun" && command[1] === "test") {
    return { runner: "bun", script: null, command: [...command], reason: "native-command" };
  }
  if (
    (command[0] === "vitest" || command[0] === "bunx" || command[0] === "npx") &&
    (command[0] === "vitest" || command[1] === "vitest")
  ) {
    return { runner: "vitest", script: null, command: [...command], reason: "native-command" };
  }

  const script = packageScriptName(command);
  if (!script) {
    return {
      runner: null,
      script: null,
      command: null,
      reason: "test-command-runner-unrecognized",
    };
  }
  const manifestPath = join(cwd, "package.json");
  if (!existsSync(manifestPath)) {
    return { runner: null, script, command: null, reason: "package-manifest-unavailable" };
  }
  const manifest = readJson<PackageManifest>(manifestPath);
  if (!manifest?.scripts) {
    return { runner: null, script, command: null, reason: "package-scripts-unavailable" };
  }
  const resolved = resolveScriptRunner(manifest.scripts, script);
  if (command.length > 3 && resolved.runner) {
    return {
      ...resolved,
      command: null,
      reason: "package-script-invocation-arguments-unresolved",
    };
  }
  return resolved;
}

function count(text: string, pattern: RegExp): number | null {
  let value: number | null = null;
  for (const match of text.matchAll(pattern)) {
    value = Number.parseInt(match[1]!, 10);
  }
  return value;
}

function evidence(
  runner: NativeTestRunner,
  script: string | null,
  values: {
    passed: number | null;
    failed: number | null;
    skipped: number | null;
    todo: number | null;
    files: number | null;
  },
  reason: string,
): TestExecutionEvidence {
  const hasExecutedCounts = values.passed !== null || values.failed !== null;
  return {
    schemaVersion: 1,
    status: hasExecutedCounts ? "available" : "incomplete",
    runner,
    script,
    executedCases: hasExecutedCounts ? (values.passed ?? 0) + (values.failed ?? 0) : null,
    executedFiles: values.files,
    passedCases: values.passed,
    failedCases: values.failed,
    skippedCases: values.skipped,
    todoCases: values.todo,
    reason,
  };
}

function outputLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.replace(ansiEscapePattern, "").trimEnd());
}

function bunEvidence(text: string, script: string | null): TestExecutionEvidence {
  const passed = count(text, /\b(\d+)\s+pass\b/g);
  const failed = count(text, /\b(\d+)\s+fail\b/g);
  const skipped = count(text, /\b(\d+)\s+skip\b/g);
  const todo = count(text, /\b(\d+)\s+todo\b/g);
  const files = count(text, /\bRan\s+\d+\s+tests?\s+across\s+(\d+)\s+files?\b/g);

  if (passed !== null || failed !== null) {
    return evidence("bun", script, { passed, failed, skipped, todo, files }, "bun-summary");
  }

  const noTests = outputLines(text).some((line) =>
    /^\s*(?:no tests found!?|0 tests?\b|ran 0 tests?\b)/i.test(line),
  );
  if (noTests) {
    return evidence(
      "bun",
      script,
      { passed: 0, failed: 0, skipped, todo, files: files ?? 0 },
      "bun-summary",
    );
  }

  return evidence(
    "bun",
    script,
    { passed: null, failed: null, skipped, todo, files },
    "bun-summary-unavailable",
  );
}

function vitestEvidence(text: string, script: string | null): TestExecutionEvidence {
  const lines = outputLines(text);
  if (
    lines.some((line) => /^\s*no test files found\b/i.test(line)) ||
    lines.some((line) => /^\s*Tests\s+no tests\b/i.test(line))
  ) {
    return evidence(
      "vitest",
      script,
      { passed: 0, failed: 0, skipped: 0, todo: 0, files: 0 },
      "vitest-summary",
    );
  }
  const testsLine = lines.filter((line) => /^\s*Tests\s+/i.test(line)).at(-1);
  if (!testsLine) {
    return evidence(
      "vitest",
      script,
      { passed: null, failed: null, skipped: null, todo: null, files: null },
      "vitest-summary-unavailable",
    );
  }

  const testFilesLine = lines.filter((line) => /^\s*Test Files\s+/i.test(line)).at(-1);
  const fileTotal = testFilesLine ? count(testFilesLine, /\((\d+)\)\s*$/g) : null;
  const filePassed = testFilesLine ? count(testFilesLine, /\b(\d+)\s+passed\b/g) : null;
  const fileFailed = testFilesLine ? count(testFilesLine, /\b(\d+)\s+failed\b/g) : null;
  const fileSkipped = testFilesLine ? count(testFilesLine, /\b(\d+)\s+skipped\b/g) : null;
  const files =
    fileTotal ??
    (filePassed !== null || fileFailed !== null || fileSkipped !== null
      ? (filePassed ?? 0) + (fileFailed ?? 0) + (fileSkipped ?? 0)
      : null);

  const passed = count(testsLine, /\b(\d+)\s+passed\b/g);
  const failed = count(testsLine, /\b(\d+)\s+failed\b/g);
  const skipped = count(testsLine, /\b(\d+)\s+skipped\b/g);
  const todo = count(testsLine, /\b(\d+)\s+todo\b/g);
  const recognizedSummary =
    passed !== null ||
    failed !== null ||
    skipped !== null ||
    todo !== null ||
    /\(\d+\)\s*$/.test(testsLine);
  if (!recognizedSummary) {
    return evidence(
      "vitest",
      script,
      { passed: null, failed: null, skipped: null, todo: null, files },
      "vitest-summary-unavailable",
    );
  }

  return evidence(
    "vitest",
    script,
    {
      passed: passed ?? 0,
      failed: failed ?? 0,
      skipped,
      todo,
      files,
    },
    "vitest-summary",
  );
}

export function collectTestExecutionEvidence(
  input: TestExecutionInput,
): TestExecutionEvidence | undefined {
  if (!isTestCapability(input.capability)) {
    return undefined;
  }
  const resolution = resolveTestRunner(input.cwd, input.command);
  if (!resolution.runner) {
    return {
      schemaVersion: 1,
      status: "unsupported",
      runner: null,
      script: resolution.script,
      executedCases: null,
      executedFiles: null,
      passedCases: null,
      failedCases: null,
      skippedCases: null,
      todoCases: null,
      reason: resolution.reason,
    };
  }

  const output = `${input.stdout}\n${input.stderr}`;
  return resolution.runner === "bun"
    ? bunEvidence(output, resolution.script)
    : vitestEvidence(output, resolution.script);
}
