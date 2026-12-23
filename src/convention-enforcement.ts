import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";

import { conventionInstallRoot } from "./convention-registry.ts";
import { csharpExplicitControlFlowFailures } from "./csharp-source-shape.ts";
import {
  capabilities,
  type Capability,
  type Component,
  type Diagnostic,
  type ResultStatus,
} from "./model.ts";
import { rustSourceOrderingOutcome } from "./rust-source-ordering.ts";
import { commandAvailable, findNearestFile, readJson, runCommand, walkFiles } from "./shared.ts";
import { csharpMemberOrderingFailures, reactPropsAdjacencyFailures } from "./source-ordering.ts";

type OxlintEnforcement = {
  kind: "oxlint";
  technologies?: string[];
  config: Record<string, unknown>;
};

type ClippyEnforcement = {
  kind: "clippy";
  technologies?: string[];
  args: string[];
};

type BuiltinEnforcement = {
  kind: "builtin";
  check:
    | "bun-default"
    | "bun-latest"
    | "case-portability"
    | "csharp-explicit-control-flow"
    | "csharp-member-order"
    | "env-example"
    | "react-props-adjacency"
    | "rust-source-order"
    | "symlink-boundaries"
    | "text-hygiene"
    | "todo-format"
    | "vitest-kinds";
};

type CapabilityEnforcement = {
  kind: "capability";
  capability: Capability;
  tiers: string[];
};

type ConventionEnforcement = {
  schemaVersion: 1;
  ruleId: string;
  enforcement: OxlintEnforcement | ClippyEnforcement | BuiltinEnforcement | CapabilityEnforcement;
};

export type ConventionCheckResult = {
  ruleId: string;
  kind: string;
  component: string;
  status: ResultStatus;
  command?: string[];
  stdout?: string;
  stderr?: string;
  error?: string;
};

const sourceExtensions = new Set([
  ".cjs",
  ".cs",
  ".cts",
  ".js",
  ".json",
  ".jsx",
  ".mjs",
  ".mts",
  ".rs",
  ".ts",
  ".tsx",
  ".yaml",
  ".yml",
]);
const todoExtensions = new Set([
  ".cjs",
  ".cs",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".py",
  ".rs",
  ".sh",
  ".toml",
  ".ts",
  ".tsx",
  ".yaml",
  ".yml",
]);
const knownTextExtensions = new Set([
  ".c",
  ".cjs",
  ".cpp",
  ".cs",
  ".csproj",
  ".css",
  ".cts",
  ".editorconfig",
  ".graphql",
  ".h",
  ".hpp",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".mts",
  ".props",
  ".py",
  ".rs",
  ".scss",
  ".sh",
  ".sln",
  ".sql",
  ".targets",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
]);
const knownTextNames = new Set([
  ".dockerignore",
  ".gitattributes",
  ".gitignore",
  "Dockerfile",
  "LICENSE",
  "Makefile",
]);
const builtinChecks = new Set([
  "bun-default",
  "bun-latest",
  "case-portability",
  "csharp-explicit-control-flow",
  "csharp-member-order",
  "env-example",
  "react-props-adjacency",
  "rust-source-order",
  "symlink-boundaries",
  "text-hygiene",
  "todo-format",
  "vitest-kinds",
]);
// BUN-001 (owner decision 2026-11-23): repositories use the latest stable Bun and declare no
// `packageManager`. `bun-latest` enforces that; `bun-default` serves convention snapshots
// installed before the decision and only rejects a declaration naming another manager.
const bunPackageManager = /^bun@\S+$/;
const ambientEnvironmentKeys = new Set([
  "CI",
  "HOME",
  "NEXT_PHASE",
  "NODE_ENV",
  "PATH",
  "PWD",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "PATHEXT",
  "USERNAME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
]);

function isAmbientEnvironmentKey(key: string): boolean {
  return (
    ambientEnvironmentKeys.has(key) ||
    key.startsWith("ACTIONS_") ||
    key.startsWith("GITHUB_") ||
    key.startsWith("RUNNER_")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTechnologies(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((technology) => typeof technology === "string"))
  );
}

function parseEnforcement(value: unknown): ConventionEnforcement | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.ruleId !== "string") {
    return;
  }
  const enforcement = value.enforcement;
  if (!isRecord(enforcement) || typeof enforcement.kind !== "string") {
    return;
  }
  // Older managed convention snapshots still contain this retired check.
  if (value.ruleId === "GIT-004" && enforcement.check === "ci-action-pins") {
    return;
  }

  if (enforcement.kind === "capability") {
    if (
      typeof enforcement.capability !== "string" ||
      !capabilities.includes(enforcement.capability as Capability) ||
      !Array.isArray(enforcement.tiers) ||
      !enforcement.tiers.every((tier) => typeof tier === "string" && tier.length > 0)
    ) {
      return;
    }
  } else if (enforcement.kind === "oxlint") {
    if (!isRecord(enforcement.config) || !validTechnologies(enforcement.technologies)) {
      return;
    }
  } else if (enforcement.kind === "clippy") {
    if (
      !Array.isArray(enforcement.args) ||
      !enforcement.args.every((arg) => typeof arg === "string") ||
      !validTechnologies(enforcement.technologies)
    ) {
      return;
    }
  } else if (enforcement.kind === "builtin") {
    if (!builtinChecks.has(String(enforcement.check))) {
      return;
    }
  } else {
    return;
  }
  return value as unknown as ConventionEnforcement;
}

function enforcementsFrom(values: unknown[]): ConventionEnforcement[] {
  const byRule = new Map<string, ConventionEnforcement>();
  for (const value of values) {
    const parsed = parseEnforcement(value);
    if (parsed) {
      byRule.set(parsed.ruleId, parsed);
    }
  }
  return [...byRule.values()].sort((left, right) => left.ruleId.localeCompare(right.ruleId));
}

function loadEnforcements(root: string): ConventionEnforcement[] {
  const installRoot = join(conventionInstallRoot(root), ".conventions", "modules");
  if (!existsSync(installRoot)) {
    return [];
  }
  return enforcementsFrom(
    walkFiles(installRoot, 20)
      .filter((file) => file.endsWith(".json"))
      .map((path) => readJson<unknown>(path)),
  );
}

/** Rule IDs whose enforcement is currently installed in the managed convention cache. */
export function installedEnforcementRuleIds(root: string): string[] {
  return loadEnforcements(root).map((item) => item.ruleId);
}

export function conventionRequiredCapabilities(root: string, tier: string): Capability[] {
  return [
    ...new Set(
      loadEnforcements(root).flatMap((item) => {
        const enforcement = item.enforcement;
        return enforcement.kind === "capability" && enforcement.tiers.includes(tier)
          ? [enforcement.capability]
          : [];
      }),
    ),
  ];
}

function appliesTo(component: Component, technologies?: string[]): boolean {
  return (
    !technologies?.length ||
    technologies.every((technology) => component.technologies.includes(technology))
  );
}

/** Tools a JavaScript/TypeScript package needs to run convention oxlint rules. */
export type ConventionPackageTool = "oxlint" | "oxlint-tsgolint";

/**
 * Per package component, the convention tools that installed rules plus `candidates` (rules a
 * group would add) need. Presence is left to the caller: CI installs only declared dependencies.
 */
export function requiredConventionPackageTools(
  root: string,
  components: Component[],
  candidates: unknown[] = [],
): Map<Component, ConventionPackageTool[]> {
  const rules = [...loadEnforcements(root), ...enforcementsFrom(candidates)];
  const required = new Map<Component, ConventionPackageTool[]>();
  for (const component of components) {
    if (component.kind !== "package") {
      continue;
    }
    const needed = new Set<ConventionPackageTool>();
    for (const item of rules) {
      const enforcement = item.enforcement;
      if (enforcement.kind !== "oxlint" || !appliesTo(component, enforcement.technologies)) {
        continue;
      }
      needed.add("oxlint");
      if (isRecord(enforcement.config.options) && enforcement.config.options.typeAware === true) {
        needed.add("oxlint-tsgolint");
      }
    }
    if (needed.size) {
      // oxlint-disable-next-line unicorn/no-array-sort -- fresh array from a Set.
      required.set(component, [...needed].sort());
    }
  }
  return required;
}

export function conventionEnforcementExecutableRequirements(
  root: string,
  components: Component[],
): Map<"oxlint" | "oxlint-tsgolint", Set<string>> {
  const requirements = new Map<"oxlint" | "oxlint-tsgolint", Set<string>>();
  const add = (name: "oxlint" | "oxlint-tsgolint", ruleId: string) => {
    const rules = requirements.get(name) ?? new Set<string>();
    rules.add(ruleId);
    requirements.set(name, rules);
  };

  for (const item of loadEnforcements(root)) {
    const enforcement = item.enforcement;
    if (
      enforcement.kind !== "oxlint" ||
      !components.some((component) => appliesTo(component, enforcement.technologies))
    ) {
      continue;
    }
    add("oxlint", item.ruleId);
    const options = enforcement.config.options;
    if (isRecord(options) && options.typeAware === true) {
      add("oxlint-tsgolint", item.ruleId);
    }
  }

  return requirements;
}

// Tools are named by package; the oxlint-tsgolint package installs its binary as `tsgolint`,
// which is also the name oxlint resolves for type-aware rules.
const toolExecutableNames: Record<string, string> = { "oxlint-tsgolint": "tsgolint" };

function executable(root: string, componentRoot: string, tool: string): string | undefined {
  const name = toolExecutableNames[tool] ?? tool;
  for (const directory of [componentRoot, root]) {
    const unix = join(directory, "node_modules", ".bin", name);
    if (existsSync(unix)) {
      return unix;
    }
    const windows = `${unix}.cmd`;
    if (existsSync(windows)) {
      return windows;
    }
  }
  return commandAvailable(name) ? name : undefined;
}

function resultStatus(status: number, error?: string): ResultStatus {
  if (error) {
    return "error";
  }
  return status === 0 ? "passed" : "failed";
}

/**
 * Convention rules run with a generated config outside the repository, so oxlint would not see the
 * component's own `.oxlintrc.json` ignore boundary (for example test fixtures). Its patterns are
 * relative to the component root, which is also the oxlint working directory, so they carry over
 * unchanged as `--ignore-pattern` arguments.
 */
function repositoryIgnoreArgs(componentRoot: string): string[] {
  const path = join(componentRoot, ".oxlintrc.json");
  if (!existsSync(path)) {
    return [];
  }
  try {
    const patterns = (JSON.parse(readFileSync(path, "utf8")) as { ignorePatterns?: unknown })
      .ignorePatterns;
    if (!Array.isArray(patterns)) {
      return [];
    }
    return patterns
      .filter((pattern): pattern is string => typeof pattern === "string" && pattern.length > 0)
      .map((pattern) => `--ignore-pattern=${pattern}`);
  } catch {
    return [];
  }
}

function runOxlint(
  root: string,
  component: Component,
  ruleId: string,
  enforcement: OxlintEnforcement,
  extraArgs: string[] = [],
): ConventionCheckResult {
  const componentRoot = component.path === "." ? root : join(root, component.path);
  const oxlint = executable(root, componentRoot, "oxlint");
  if (!oxlint) {
    return {
      ruleId,
      kind: enforcement.kind,
      component: component.name,
      status: "unavailable",
      error: "oxlint is required to enforce this installed convention",
    };
  }

  const temporary = mkdtempSync(join(tmpdir(), "coding-tooling-oxlint-"));
  const config = join(temporary, "config.json");
  try {
    writeFileSync(config, `${JSON.stringify(enforcement.config, null, 2)}\n`);
    const command = [
      oxlint,
      "--config",
      config,
      ...repositoryIgnoreArgs(componentRoot),
      ...extraArgs,
      ".",
    ];
    const outcome = runCommand(command[0], command.slice(1), componentRoot);
    return {
      ruleId,
      kind: enforcement.kind,
      component: component.name,
      status: resultStatus(outcome.status, outcome.error),
      command,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      error: outcome.error,
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function runClippy(
  root: string,
  component: Component,
  ruleId: string,
  enforcement: ClippyEnforcement,
): ConventionCheckResult {
  if (!commandAvailable("cargo")) {
    return {
      ruleId,
      kind: enforcement.kind,
      component: component.name,
      status: "unavailable",
      error: "cargo is required to enforce this installed convention",
    };
  }
  const componentRoot = component.path === "." ? root : join(root, component.path);
  const command = ["cargo", ...enforcement.args];
  const outcome = runCommand(command[0], command.slice(1), componentRoot);
  return {
    ruleId,
    kind: enforcement.kind,
    component: component.name,
    status: resultStatus(outcome.status, outcome.error),
    command,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    error: outcome.error,
  };
}

type RepositoryFile = {
  absolutePath: string;
  relativePath: string;
  gitMode?: string;
};

function sortRepositoryFiles(files: RepositoryFile[]): RepositoryFile[] {
  return files.sort((left, right) => {
    if (left.relativePath < right.relativePath) {
      return -1;
    }
    return left.relativePath > right.relativePath ? 1 : 0;
  });
}

function trackedRepositoryFiles(root: string): RepositoryFile[] | undefined {
  const tracked = runCommand("git", ["ls-files", "--stage", "-z"], root);
  if (tracked.status !== 0) {
    return undefined;
  }

  const files: RepositoryFile[] = [];
  for (const entry of tracked.stdout.split("\0")) {
    if (!entry) {
      continue;
    }
    const separator = entry.indexOf("\t");
    if (separator < 0) {
      continue;
    }
    const metadata = entry.slice(0, separator);
    const relativePath = entry.slice(separator + 1);
    const match = metadata.match(/^(\d{6}) [0-9a-f]+ \d+$/);
    if (!match || !relativePath) {
      continue;
    }
    const [, gitMode] = match;
    files.push({
      absolutePath: join(root, ...relativePath.split("/")),
      relativePath,
      gitMode,
    });
  }
  return sortRepositoryFiles(files);
}

function repositoryFiles(root: string): RepositoryFile[] {
  const walked = walkFiles(root, 20)
    .map((absolutePath) => ({
      absolutePath,
      relativePath: relative(root, absolutePath).replaceAll("\\", "/"),
    }))
    .filter((file) => !file.relativePath.startsWith(".conventions/"));
  const tracked = trackedRepositoryFiles(root);
  if (!tracked) {
    return sortRepositoryFiles(walked);
  }

  const files = new Map(walked.map((file) => [file.relativePath, file]));
  for (const file of tracked) {
    if (!file.relativePath.startsWith(".conventions/")) {
      files.set(file.relativePath, file);
    }
  }
  return sortRepositoryFiles([...files.values()]);
}

function textHygieneFiles(root: string): RepositoryFile[] {
  const tracked = trackedRepositoryFiles(root);
  if (tracked) {
    return tracked.filter((file) => !file.relativePath.startsWith(".conventions/"));
  }

  return sortRepositoryFiles(
    walkFiles(root, 20, {
      includeIgnoredDirectories: ["bin", "build", "dist", "fixtures", "obj", "target"],
    }).map((absolutePath) => ({
      absolutePath,
      relativePath: relative(root, absolutePath).replaceAll("\\", "/"),
    })),
  );
}

function builtinResult(ruleId: string, check: string, failures: string[]): ConventionCheckResult {
  return {
    ruleId,
    kind: `builtin:${check}`,
    component: "repository",
    status: failures.length ? "failed" : "passed",
    stderr: failures.join("\n"),
  };
}

function bunDefault(
  root: string,
  components: Component[],
  ruleId: string,
  check: "bun-default" | "bun-latest",
): ConventionCheckResult {
  const failures: string[] = [];
  const packages = components.filter((item) => item.kind === "package");
  const declarations = new Map<string, string>();
  if (packages.length > 0) {
    const rootManager = readJson<{ packageManager?: string }>(
      join(root, "package.json"),
    )?.packageManager;
    if (rootManager) {
      declarations.set("repository", rootManager);
    }
  }
  for (const component of packages) {
    const componentRoot = component.path === "." ? root : join(root, component.path);
    const manager = readJson<{ packageManager?: string }>(
      join(componentRoot, "package.json"),
    )?.packageManager;
    if (manager && component.path !== ".") {
      declarations.set(component.name, manager);
    }
  }
  for (const [owner, manager] of declarations) {
    if (check === "bun-latest") {
      failures.push(
        `${owner}: remove packageManager (${manager}) from package.json; BUN-001 uses the latest stable Bun`,
      );
    } else if (!bunPackageManager.test(manager)) {
      failures.push(`${owner}: packageManager must name Bun, got ${manager}`);
    }
  }

  for (const component of packages) {
    const componentRoot = component.path === "." ? root : join(root, component.path);

    const hasBunLock = [componentRoot, root].some(
      (directory) =>
        existsSync(join(directory, "bun.lock")) || existsSync(join(directory, "bun.lockb")),
    );
    if (!hasBunLock) {
      failures.push(`${component.name}: no bun.lock or bun.lockb is present`);
    }

    const conflictingLocks = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"].filter((name) =>
      existsSync(join(componentRoot, name)),
    );
    if (conflictingLocks.length > 0) {
      failures.push(`${component.name}: conflicting lockfile(s): ${conflictingLocks.join(", ")}`);
    }
  }
  return builtinResult(ruleId, check, failures);
}

const viteBuiltinEnvKeys = new Set(["BASE_URL", "DEV", "MODE", "PROD", "SSR"]);

function hasNonViteReference(content: string, key: string): boolean {
  return new RegExp(`\\b(?:process|Bun)\\.env\\.${key}\\b|["']${key}["']`).test(content);
}

function envKeysFromSource(content: string): string[] {
  const expressions = [
    /\b(?:process|Bun)\.env\.([A-Z][A-Z0-9_]*)/g,
    /\bimport\.meta\.env\.([A-Z][A-Z0-9_]*)/g,
    /\bDeno\.env\.get\(\s*["']([A-Z][A-Z0-9_]*)["']\s*\)/g,
    /\bstd::env::var(?:_os)?\(\s*["']([A-Z][A-Z0-9_]*)["']\s*\)/g,
    /\bEnvironment\.GetEnvironmentVariable\(\s*["']([A-Z][A-Z0-9_]*)["']\s*\)/g,
  ];
  const keys = new Set<string>();
  for (const expression of expressions) {
    for (const match of content.matchAll(expression)) {
      keys.add(match[1]);
    }
  }
  // Vite defines these on import.meta.env itself; they are not repository environment contract.
  for (const match of content.matchAll(/\bimport\.meta\.env\.([A-Z][A-Z0-9_]*)/g)) {
    if (viteBuiltinEnvKeys.has(match[1]) && !hasNonViteReference(content, match[1])) {
      keys.delete(match[1]);
    }
  }
  return [...keys].filter((key) => !isAmbientEnvironmentKey(key));
}

function envFileKeys(path: string): Set<string> {
  if (!existsSync(path)) {
    return new Set();
  }
  const keys = new Set<string>();
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match) {
      keys.add(match[1]);
    }
  }
  return keys;
}

function envExample(root: string, ruleId: string): ConventionCheckResult {
  const failures: string[] = [];
  const tracked = runCommand("git", ["ls-files"], root);
  if (tracked.status === 0) {
    const trackedEnv = tracked.stdout
      .split(/\r?\n/)
      .filter((path) => basename(path) === ".env" || basename(path).startsWith(".env.local"));
    if (trackedEnv.length > 0) {
      failures.push(`tracked local environment file(s): ${trackedEnv.join(", ")}`);
    }
  }

  for (const file of walkFiles(root, 8)) {
    const relativePath = relative(root, file).replaceAll("\\", "/");
    if (relativePath.startsWith(".conventions/") || !sourceExtensions.has(extname(file))) {
      continue;
    }
    try {
      if (statSync(file).size > 1_000_000) {
        continue;
      }
      const keys = envKeysFromSource(readFileSync(file, "utf8"));
      if (keys.length === 0) {
        continue;
      }
      const example = findNearestFile(dirname(file), root, [".env.example"]);
      if (!example) {
        failures.push(`${relativePath}: uses ${keys.join(", ")} but has no .env.example in scope`);
        continue;
      }
      const documented = envFileKeys(example);
      const missing = keys.filter((key) => !documented.has(key));
      if (missing.length > 0) {
        failures.push(
          `${relativePath}: ${relative(root, example)} is missing ${missing.join(", ")}`,
        );
      }
    } catch {
      // Ignore unreadable/non-text source candidates; normal repository checks can diagnose them.
    }
  }

  return builtinResult(ruleId, "env-example", failures);
}

function commentText(line: string): string | undefined {
  const lineComment = line.match(/(?:^|[\s;)}\]])\/\/(.*)$/)?.[1];
  if (lineComment !== undefined) {
    return lineComment;
  }
  const hashComment = line.match(/(?:^|\s)#(.*)$/)?.[1];
  if (hashComment !== undefined) {
    return hashComment;
  }
  const blockStart = line.match(/(?:^|[\s;)}\]])\/\*(.*)$/)?.[1];
  if (blockStart !== undefined) {
    return blockStart;
  }
  return line.match(/^\s*\*(.*)$/)?.[1];
}

function todoFormat(root: string, ruleId: string): ConventionCheckResult {
  const failures: string[] = [];
  for (const file of walkFiles(root, 10)) {
    const relativePath = relative(root, file).replaceAll("\\", "/");
    if (relativePath.startsWith(".conventions/") || !todoExtensions.has(extname(file))) {
      continue;
    }
    try {
      if (statSync(file).size > 1_000_000) {
        continue;
      }
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        const comment = commentText(line);
        if (!comment || (!/\bTODO\b/.test(comment) && !/\bFIXME\b/.test(comment))) {
          continue;
        }
        if (/\bFIXME\b/.test(comment)) {
          failures.push(
            `${relativePath}:${index + 1}: use TODO: ... or TODO(#123): ... instead of FIXME`,
          );
          continue;
        }
        if (!/\bTODO(?:\(#\d+\))?:\s+\S/.test(comment)) {
          failures.push(
            `${relativePath}:${index + 1}: TODO must use TODO: <description> or TODO(#123): <description>`,
          );
        }
      }
    } catch {
      // Ignore unreadable/non-text source candidates; normal repository checks can diagnose them.
    }
  }

  return builtinResult(ruleId, "todo-format", failures);
}

function textHygiene(root: string, ruleId: string): ConventionCheckResult {
  const failures: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });

  for (const file of textHygieneFiles(root)) {
    if (file.gitMode === "160000" || file.gitMode === "120000") {
      continue;
    }

    let stats;
    try {
      stats = lstatSync(file.absolutePath);
    } catch {
      continue;
    }
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 5_000_000) {
      continue;
    }

    const buffer = readFileSync(file.absolutePath);
    const knownText =
      knownTextExtensions.has(extname(file.absolutePath).toLowerCase()) ||
      knownTextNames.has(basename(file.absolutePath));
    if (buffer.includes(0) && !knownText) {
      continue;
    }

    try {
      decoder.decode(buffer);
    } catch {
      if (knownText) {
        failures.push(`${file.relativePath}: text file is not valid UTF-8`);
      }
      continue;
    }

    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      failures.push(`${file.relativePath}: UTF-8 BOM is not allowed`);
    }
    if (buffer.includes(0x0d)) {
      failures.push(`${file.relativePath}: use LF line endings`);
    }
  }

  return builtinResult(ruleId, "text-hygiene", failures);
}

function withinRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function symlinkBoundaries(root: string, ruleId: string): ConventionCheckResult {
  const failures: string[] = [];
  const absoluteRoot = resolve(root);
  for (const file of repositoryFiles(root)) {
    let stats;
    try {
      stats = lstatSync(file.absolutePath);
    } catch {
      continue;
    }
    if (!stats.isSymbolicLink()) {
      continue;
    }
    const target = resolve(dirname(file.absolutePath), readlinkSync(file.absolutePath));
    if (!withinRoot(absoluteRoot, target)) {
      failures.push(`${file.relativePath}: symlink target escapes repository boundary`);
    }
  }
  return builtinResult(ruleId, "symlink-boundaries", failures);
}

function casePortability(root: string, ruleId: string): ConventionCheckResult {
  const failures: string[] = [];
  const seen = new Map<string, string>();
  for (const file of repositoryFiles(root)) {
    const segments = file.relativePath.split("/");
    for (let index = 0; index < segments.length; index += 1) {
      const candidate = segments.slice(0, index + 1).join("/");
      const key = candidate.normalize("NFC").toLowerCase();
      const previous = seen.get(key);
      if (previous && previous !== candidate) {
        failures.push(
          `${previous} and ${candidate}: path segments collide on case-insensitive filesystems`,
        );
        break;
      }
      seen.set(key, candidate);
    }
  }
  return builtinResult(ruleId, "case-portability", failures);
}

const otherTestKindPattern =
  /\.(?:e2e|visual|storybook|smoke|accessibility|a11y|contract)\.(?:test|spec)\.[cm]?[jt]sx?$/;

function vitestKinds(root: string, components: Component[], ruleId: string): ConventionCheckResult {
  const failures: string[] = [];
  for (const component of components.filter((item) => item.kind === "package")) {
    const componentRoot = component.path === "." ? root : join(root, component.path);
    const manifest = readJson<{
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }>(join(componentRoot, "package.json"));
    const dependencies = { ...manifest?.dependencies, ...manifest?.devDependencies };
    if (!("vitest" in dependencies)) {
      continue;
    }

    let hasUnit = false;
    let hasIntegration = false;
    let hasBenchmark = false;
    const generic: string[] = [];
    for (const file of walkFiles(componentRoot, 8)) {
      const name = basename(file);
      if (/\.unit\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)) {
        hasUnit = true;
      } else if (/\.integration\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)) {
        hasIntegration = true;
      } else if (/\.bench\.[cm]?[jt]sx?$/.test(name)) {
        hasBenchmark = true;
      } else if (otherTestKindPattern.test(name)) {
        // Browser and contract suites (usually Playwright) already name their execution kind.
        continue;
      } else if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)) {
        generic.push(relative(componentRoot, file));
      }
    }

    if (generic.length > 0) {
      failures.push(`${component.name}: test kind missing in ${generic.join(", ")}`);
    }
    const scripts = manifest?.scripts ?? {};
    if (hasUnit && !("test:unit" in scripts)) {
      failures.push(`${component.name}: missing test:unit script`);
    }
    if (hasIntegration && !("test:integration" in scripts)) {
      failures.push(`${component.name}: missing test:integration script`);
    }
    if (hasBenchmark && !("benchmark" in scripts) && !("bench" in scripts)) {
      failures.push(`${component.name}: missing benchmark or bench script`);
    }
  }

  return builtinResult(ruleId, "vitest-kinds", failures);
}

function runBuiltin(
  root: string,
  components: Component[],
  ruleId: string,
  check: BuiltinEnforcement["check"],
): ConventionCheckResult {
  switch (check) {
    case "bun-default":
    case "bun-latest":
      return bunDefault(root, components, ruleId, check);
    case "case-portability":
      return casePortability(root, ruleId);
    case "csharp-explicit-control-flow":
      return builtinResult(
        ruleId,
        "csharp-explicit-control-flow",
        csharpExplicitControlFlowFailures(root, components),
      );
    case "csharp-member-order":
      return builtinResult(
        ruleId,
        "csharp-member-order",
        csharpMemberOrderingFailures(root, components),
      );
    case "env-example":
      return envExample(root, ruleId);
    case "react-props-adjacency":
      return builtinResult(
        ruleId,
        "react-props-adjacency",
        reactPropsAdjacencyFailures(root, components),
      );
    case "rust-source-order": {
      const outcome = rustSourceOrderingOutcome(root, components);
      return {
        ruleId,
        kind: "builtin:rust-source-order",
        component: "repository",
        ...outcome,
      };
    }
    case "symlink-boundaries":
      return symlinkBoundaries(root, ruleId);
    case "text-hygiene":
      return textHygiene(root, ruleId);
    case "todo-format":
      return todoFormat(root, ruleId);
    case "vitest-kinds":
      return vitestKinds(root, components, ruleId);
  }
}

function diagnostic(result: ConventionCheckResult): Diagnostic | undefined {
  if (result.status === "passed") {
    return undefined;
  }
  let detail: string;
  if (result.error) {
    detail = `: ${result.error}`;
  } else if (result.stderr) {
    detail = `: ${result.stderr}`;
  } else {
    detail = "";
  }
  return {
    code:
      result.status === "unavailable"
        ? "convention-enforcement-unavailable"
        : "convention-enforcement-failed",
    message: `${result.ruleId} ${result.status} for ${result.component}${detail}`,
  };
}

export function runConventionChecks(
  root: string,
  components: Component[],
): {
  status: ResultStatus;
  results: ConventionCheckResult[];
  diagnostics: Diagnostic[];
} {
  const results: ConventionCheckResult[] = [];
  for (const item of loadEnforcements(root)) {
    const enforcement = item.enforcement;
    if (enforcement.kind === "capability") {
      continue;
    }

    if (enforcement.kind === "builtin") {
      const result = runBuiltin(root, components, item.ruleId, enforcement.check);
      results.push(result);
      if (result.status !== "passed") {
        break;
      }
      continue;
    }

    let failed = false;
    for (const component of components.filter((candidate) =>
      appliesTo(candidate, enforcement.technologies),
    )) {
      const result =
        enforcement.kind === "oxlint"
          ? runOxlint(root, component, item.ruleId, enforcement)
          : runClippy(root, component, item.ruleId, enforcement);
      results.push(result);
      if (result.status !== "passed") {
        failed = true;
        break;
      }
    }
    if (failed) {
      break;
    }
  }

  const diagnostics = results.map(diagnostic).filter((item): item is Diagnostic => Boolean(item));
  let status: ResultStatus;
  if (results.some((item) => item.status === "error")) {
    status = "error";
  } else if (results.some((item) => item.status === "failed")) {
    status = "failed";
  } else if (results.some((item) => item.status === "unavailable")) {
    status = "unavailable";
  } else {
    status = "passed";
  }
  return { status, results, diagnostics };
}

export type EnforcementPreview = {
  ruleId: string;
  kind: string;
  tools: string[];
  missingTools: string[];
  status: "passed" | "failed" | "unavailable" | "not-previewed" | "not-applicable";
  violations: number | null;
  sample: string[];
};

function builtinPreviewStatus(status: ResultStatus): EnforcementPreview["status"] {
  if (status === "passed") {
    return "passed";
  }
  return status === "failed" ? "failed" : "unavailable";
}

function previewClippy(
  root: string,
  applicable: Component[],
  ruleId: string,
  enforcement: ClippyEnforcement,
  base: { ruleId: string; kind: string },
): EnforcementPreview {
  const tools = ["cargo", "clippy"];
  if (!commandAvailable("cargo")) {
    return {
      ...base,
      tools,
      missingTools: ["cargo"],
      status: "unavailable",
      violations: null,
      sample: [],
    };
  }
  if (runCommand("cargo", ["clippy", "--version"], root).status !== 0) {
    return {
      ...base,
      tools,
      missingTools: ["clippy"],
      status: "unavailable",
      violations: null,
      sample: [],
    };
  }
  // Short diagnostics put one `path:line:col: error: ...` line per finding; the flag must precede
  // the `--` that starts clippy's own lint arguments.
  const separator = enforcement.args.indexOf("--");
  const args =
    separator < 0
      ? [...enforcement.args, "--message-format=short"]
      : [
          ...enforcement.args.slice(0, separator),
          "--message-format=short",
          ...enforcement.args.slice(separator),
        ];
  let status: EnforcementPreview["status"] = "passed";
  let violations: number | null = 0;
  const sample: string[] = [];
  for (const component of applicable) {
    const result = runClippy(root, component, ruleId, { ...enforcement, args });
    if (result.status === "passed") {
      continue;
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split("\n");
    const errors = output.filter((line) => /^\S+:\d+:\d+: error[:[]/.test(line));
    const prefix = component.path === "." ? "" : `${component.path}/`;
    if (result.status !== "failed" || errors.length === 0) {
      // Could not check (for example --frozen without a committed Cargo.lock, or a build error).
      const reason = output.filter((line) => line.startsWith("error")).slice(0, 2);
      return {
        ...base,
        tools,
        missingTools: [],
        status: "unavailable",
        violations: null,
        sample: reason.length ? reason : [result.error ?? "clippy did not run"],
      };
    }
    status = "failed";
    violations = (violations ?? 0) + errors.length;
    sample.push(...errors.slice(0, 3 - sample.length).map((line) => `${prefix}${line}`));
  }
  return { ...base, tools, missingTools: [], status, violations, sample };
}

/**
 * Read-only preview of what enforcing convention rules from a not-yet-installed snapshot would
 * report today. Oxlint, clippy and builtin checks run without fixes; capability enforcement is only
 * described because it needs a tier run.
 */
export function previewConventionEnforcement(
  root: string,
  components: Component[],
  values: unknown[],
  options: { run: boolean } = { run: true },
): EnforcementPreview[] {
  return enforcementsFrom(values).map((item) => {
    const enforcement = item.enforcement;
    const base = { ruleId: item.ruleId, kind: enforcement.kind };
    if (enforcement.kind === "capability") {
      return {
        ...base,
        tools: [],
        missingTools: [],
        status: "not-previewed",
        violations: null,
        sample: [
          `Requires capability ${enforcement.capability} in tiers ${enforcement.tiers.join(", ")}`,
        ],
      };
    }
    if (enforcement.kind === "builtin") {
      if (!options.run) {
        return {
          ...base,
          tools: [],
          missingTools: [],
          status: "not-previewed",
          violations: null,
          sample: [],
        };
      }
      const result = runBuiltin(root, components, item.ruleId, enforcement.check);
      const lines = `${result.stdout ?? ""}${result.stderr ?? ""}`.split("\n").filter(Boolean);
      return {
        ...base,
        tools: [],
        missingTools: [],
        status: builtinPreviewStatus(result.status),
        violations: result.status === "failed" ? Math.max(lines.length, 1) : 0,
        sample: lines.slice(0, 3),
      };
    }
    const applicable = components.filter((component) =>
      appliesTo(component, enforcement.technologies),
    );
    const typeAware =
      enforcement.kind === "oxlint" &&
      isRecord(enforcement.config.options) &&
      enforcement.config.options.typeAware === true;
    let tools: string[];
    if (enforcement.kind !== "oxlint") {
      tools = ["cargo"];
    } else if (typeAware) {
      tools = ["oxlint", "oxlint-tsgolint"];
    } else {
      tools = ["oxlint"];
    }
    const missingTools = tools.filter(
      (tool) =>
        tool !== "cargo" &&
        !applicable.every((component) =>
          executable(root, component.path === "." ? root : join(root, component.path), tool),
        ),
    );
    if (!applicable.length) {
      return {
        ...base,
        tools,
        missingTools: [],
        status: "not-applicable",
        violations: 0,
        sample: [],
      };
    }
    if (!options.run) {
      return {
        ...base,
        tools,
        missingTools,
        status: "not-previewed",
        violations: null,
        sample: [],
      };
    }
    if (enforcement.kind === "clippy") {
      return previewClippy(root, applicable, item.ruleId, enforcement, base);
    }
    if (missingTools.length) {
      return { ...base, tools, missingTools, status: "unavailable", violations: null, sample: [] };
    }
    // Oxlint picks its default text style from the environment; request the compact `unix`
    // format (one `[Error/...]` line per diagnostic) and judge pass/fail by exit status.
    let status: EnforcementPreview["status"] = "passed";
    let violations: number | null = 0;
    const sample: string[] = [];
    for (const component of applicable) {
      const result = runOxlint(root, component, item.ruleId, enforcement, ["--format", "unix"]);
      if (result.status === "passed") {
        continue;
      }
      if (/ENOBUFS/.test(result.error ?? "")) {
        // Output beyond the capture limit: certainly failing, count unknown.
        status = "failed";
        violations = null;
        continue;
      }
      if (result.status !== "failed") {
        status = "unavailable";
        violations = null;
        break;
      }
      status = "failed";
      const errors = (result.stdout ?? "").split("\n").filter((line) => /\[Error\//.test(line));
      if (violations !== null) {
        violations += errors.length;
      }
      const prefix = component.path === "." ? "" : `${component.path}/`;
      sample.push(...errors.slice(0, 3 - sample.length).map((line) => `${prefix}${line}`));
    }
    return { ...base, tools, missingTools, status, violations, sample };
  });
}
