import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import { resolveConventionSource } from "./conventions.ts";
import type {
  Capability,
  Diagnostic,
  ResultEnvelope,
  ResultOperation,
  ResultStatus,
} from "./model.ts";
import {
  reconcileTextFile,
  reconciliationChanged,
  type ReconcileFileResult,
} from "./reconciliation.ts";
import { readJson, runCommand, walkFiles } from "./shared.ts";

type RegistryConfiguration = {
  rule: string;
  path: string;
  tool: "oxlint" | "oxfmt";
  capability: Capability;
};

type RegistryModule = {
  description?: string;
  sources: string[];
  assets?: string[];
  configurations?: RegistryConfiguration[];
  dependencies?: string[];
};

type RegistryManifest = {
  schemaVersion: 1;
  modules: Record<string, RegistryModule>;
  profiles?: Record<string, string[]>;
};

type ConsumerManifest = {
  schemaVersion: 1;
  registry: "coding-agent-conventions";
  modules: string[];
};

type ConventionLock = {
  schemaVersion: 1 | 2;
  requestedModules: string[];
  resolvedModules: string[];
  files: Record<string, string>;
  legacySourceRevision?: string;
};

type RegistryOptions = {
  root: string;
  conventionsRoot?: string;
  registryPath?: string;
  profile?: string;
};

type InstalledConfiguration = RegistryConfiguration & { module: string; path: string };

type Snapshot = {
  sourceRevision: string;
  requestedModules: string[];
  resolvedModules: string[];
  files: Map<string, string>;
};

type RuleBriefing = {
  id: string;
  title: string;
  directive?: string;
  path: string;
};

type MaterializationResult = {
  lock: ConventionLock;
  created: string[];
  changed: string[];
  removed: string[];
  unchanged: string[];
  lockReconciliation: ReconcileFileResult;
};

const manifestName = "conventions.json";
const lockName = "conventions.lock.json";
const installDirectory = ".conventions";
const configurationManifestName = "configurations.json";
const moduleNamePattern = /^[a-z0-9][a-z0-9-]*$/;
const ruleIdPattern = /^[A-Z][A-Z0-9-]*-\d+$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const ruleHeadingPattern = /^##\s+([A-Z][A-Z0-9-]*-\d+)\s+—\s+(.+?)\s*$/;
const bulletPattern = /^\s*[-*]\s+(.+?)\s*$/;
const supportedConfigurationCapabilities = new Set<Capability>(["lint", "format:check"]);

function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function writeJson(path: string, value: unknown): ReconcileFileResult {
  return reconcileTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function revision(root: string): string {
  const head = runCommand("git", ["rev-parse", "HEAD"], root);
  if (head.status !== 0 || !head.stdout.trim()) {
    return "unversioned";
  }
  const status = runCommand("git", ["status", "--porcelain"], root);
  const suffix = status.status === 0 && status.stdout.trim() ? "-dirty" : "";
  return `${head.stdout.trim()}${suffix}`;
}

/**
 * Freshness of the convention authority checkout against its upstream tracking branch, using only
 * local refs (no fetch): REPO-018 requires adopting from the current authority, and a checkout that
 * is behind its last-fetched upstream would silently install an older snapshot.
 */
export type AuthorityFreshness = {
  revision: string;
  upstream: string | null;
  behind: number | null;
  ahead: number | null;
  dirty: boolean;
  status: "current" | "behind" | "diverged" | "dirty" | "untracked" | "unversioned";
};

export function authorityFreshness(sourceRoot: string): AuthorityFreshness {
  const current = revision(sourceRoot);
  const dirty = current.endsWith("-dirty");
  const base = { revision: current, upstream: null, behind: null, ahead: null, dirty };
  if (current === "unversioned") {
    return { ...base, status: "unversioned" };
  }
  const upstream = runCommand(
    "git",
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    sourceRoot,
  );
  if (upstream.status !== 0 || !upstream.stdout.trim()) {
    return { ...base, status: dirty ? "dirty" : "untracked" };
  }
  const counts = runCommand(
    "git",
    ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
    sourceRoot,
  );
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
  if (counts.status !== 0 || !Number.isInteger(ahead) || !Number.isInteger(behind)) {
    return { ...base, upstream: upstream.stdout.trim(), status: dirty ? "dirty" : "untracked" };
  }
  let status: AuthorityFreshness["status"] = "current";
  if (behind > 0) {
    status = ahead > 0 ? "diverged" : "behind";
  } else if (dirty) {
    status = "dirty";
  }
  return { ...base, upstream: upstream.stdout.trim(), behind, ahead, status };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isModuleName(value: unknown): value is string {
  return typeof value === "string" && moduleNamePattern.test(value);
}

function isModuleList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isModuleName) && new Set(value).size === value.length;
}

function isManagedPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) {
    return false;
  }
  const segments = path.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function isPathList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && isManagedPath(item)) &&
    new Set(value).size === value.length
  );
}

function isFileHashRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) {
    return false;
  }
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(
      ([path, digest]) =>
        isManagedPath(path) && typeof digest === "string" && sha256Pattern.test(digest),
    )
  );
}

function assertModuleName(name: string): void {
  if (!isModuleName(name)) {
    throw new Error(`Invalid convention module name: ${name}`);
  }
}

function parseConfiguration(
  value: unknown,
  moduleName: string,
  assets: string[],
): RegistryConfiguration {
  if (!isRecord(value)) {
    throw new Error(`Convention module ${moduleName} has invalid configuration metadata`);
  }
  const rule = value.rule;
  const path = value.path;
  const tool = value.tool;
  const capability = value.capability;
  if (typeof rule !== "string" || !ruleIdPattern.test(rule)) {
    throw new Error(`Convention module ${moduleName} has invalid configuration rule`);
  }
  if (typeof path !== "string" || !isManagedPath(path) || !assets.includes(path)) {
    throw new Error(
      `Convention module ${moduleName} configuration ${rule} must reference a declared asset`,
    );
  }
  if (tool !== "oxlint" && tool !== "oxfmt") {
    throw new Error(
      `Convention module ${moduleName} configuration ${rule} uses unsupported tool: ${String(tool)}`,
    );
  }
  if (
    typeof capability !== "string" ||
    !supportedConfigurationCapabilities.has(capability as Capability) ||
    (tool === "oxlint" && capability !== "lint") ||
    (tool === "oxfmt" && capability !== "format:check")
  ) {
    throw new Error(`Convention module ${moduleName} configuration ${rule} has invalid capability`);
  }
  return { rule, path, tool, capability: capability as Capability };
}

function loadRegistry(sourceRoot: string): RegistryManifest {
  const path = join(sourceRoot, "registry", "registry.json");
  const value = readJson<unknown>(path);
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.modules)) {
    throw new Error(`Invalid convention registry manifest: ${path}`);
  }

  const modules: Record<string, RegistryModule> = {};
  for (const [name, rawModule] of Object.entries(value.modules)) {
    assertModuleName(name);
    if (!isRecord(rawModule) || !Array.isArray(rawModule.sources)) {
      throw new Error(`Invalid convention registry module: ${name}`);
    }
    const sources = rawModule.sources;
    if (
      !sources.length ||
      !sources.every((source) => typeof source === "string" && source.length > 0)
    ) {
      throw new Error(`Convention module ${name} has invalid sources`);
    }
    const assets = rawModule.assets ?? [];
    if (!isPathList(assets)) {
      throw new Error(`Convention module ${name} has invalid assets`);
    }
    const rawConfigurations = rawModule.configurations ?? [];
    if (!Array.isArray(rawConfigurations)) {
      throw new Error(`Convention module ${name} has invalid configurations`);
    }
    const configurations = rawConfigurations.map((item) => parseConfiguration(item, name, assets));
    const dependencies = rawModule.dependencies ?? [];
    if (!isModuleList(dependencies)) {
      throw new Error(`Convention module ${name} has invalid dependencies`);
    }
    modules[name] = {
      description: typeof rawModule.description === "string" ? rawModule.description : undefined,
      sources: sources as string[],
      assets,
      configurations,
      dependencies,
    };
  }

  let profiles: Record<string, string[]> | undefined;
  if (value.profiles !== undefined) {
    if (!isRecord(value.profiles)) {
      throw new Error(`Invalid convention registry profiles: ${path}`);
    }
    profiles = {};
    for (const [name, modulesForProfile] of Object.entries(value.profiles)) {
      if (!name || !isModuleList(modulesForProfile)) {
        throw new Error(`Invalid convention registry profile: ${name}`);
      }
      profiles[name] = modulesForProfile;
    }
  }

  return { schemaVersion: 1, modules, profiles };
}

function loadConsumer(root: string): ConsumerManifest | undefined {
  const value = readJson<unknown>(join(root, manifestName));
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.registry !== "coding-agent-conventions" ||
    !isModuleList(value.modules)
  ) {
    return undefined;
  }
  return { schemaVersion: 1, registry: "coding-agent-conventions", modules: value.modules };
}

function loadLock(root: string): ConventionLock | undefined {
  const value = readJson<unknown>(join(root, lockName));
  if (!isRecord(value)) {
    return undefined;
  }
  const legacyV1 =
    value.schemaVersion === 1 &&
    typeof value.sourceRevision === "string" &&
    value.sourceRevision.length > 0;
  const currentV2 =
    value.schemaVersion === 2 && !Object.prototype.hasOwnProperty.call(value, "sourceRevision");
  if (
    (!legacyV1 && !currentV2) ||
    !isModuleList(value.requestedModules) ||
    !isModuleList(value.resolvedModules) ||
    !isFileHashRecord(value.files) ||
    !Object.prototype.hasOwnProperty.call(value.files, "index.md")
  ) {
    return undefined;
  }
  return {
    schemaVersion: value.schemaVersion as 1 | 2,
    requestedModules: value.requestedModules,
    resolvedModules: value.resolvedModules,
    files: value.files,
    legacySourceRevision: legacyV1 ? (value.sourceRevision as string) : undefined,
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function resolveRequestedModules(
  registry: RegistryManifest,
  modules: string[],
  profile?: string,
): string[] {
  const profileModules = profile ? registry.profiles?.[profile] : undefined;
  if (profile && !profileModules) {
    throw new Error(`Unknown convention profile: ${profile}`);
  }
  const requested = unique([...(profileModules ?? []), ...modules]);
  for (const module of requested) {
    assertModuleName(module);
    if (!registry.modules[module]) {
      throw new Error(`Unknown convention module: ${module}`);
    }
  }
  return requested;
}

function resolveDependencies(registry: RegistryManifest, requested: string[]): string[] {
  const resolved: string[] = [];
  const active = new Set<string>();
  const done = new Set<string>();
  function visit(name: string): void {
    assertModuleName(name);
    if (done.has(name)) {
      return;
    }
    if (active.has(name)) {
      throw new Error(`Convention module dependency cycle at ${name}`);
    }
    const module = registry.modules[name];
    if (!module) {
      throw new Error(`Unknown convention module dependency: ${name}`);
    }
    active.add(name);
    for (const dependency of module.dependencies ?? []) {
      visit(dependency);
    }
    active.delete(name);
    done.add(name);
    resolved.push(name);
  }
  for (const name of requested) {
    visit(name);
  }
  return resolved;
}

function withinRoot(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

function safeRealPath(sourceRoot: string, candidate: string, label: string): string {
  const realRoot = realpathSync(sourceRoot);
  const realCandidate = realpathSync(candidate);
  if (!withinRoot(realRoot, realCandidate)) {
    throw new Error(`Convention source escapes registry root: ${label}`);
  }
  return realCandidate;
}

function sourceFiles(sourceRoot: string, source: string): string[] {
  const root = resolve(sourceRoot);
  const absolute = resolve(root, source);
  if (!withinRoot(root, absolute)) {
    throw new Error(`Convention source escapes registry root: ${source}`);
  }
  if (!existsSync(absolute)) {
    throw new Error(`Convention source does not exist: ${source}`);
  }
  const realSource = safeRealPath(root, absolute, source);
  if (statSync(realSource).isFile()) {
    return [realSource];
  }
  return walkFiles(realSource, 12)
    .filter((file) => file.endsWith(".md"))
    .map((file) => safeRealPath(root, file, source))
    .sort();
}

function assetFile(sourceRoot: string, asset: string): string {
  const root = resolve(sourceRoot);
  const absolute = resolve(root, asset);
  if (!withinRoot(root, absolute)) {
    throw new Error(`Convention asset escapes registry root: ${asset}`);
  }
  if (!existsSync(absolute)) {
    throw new Error(`Convention asset does not exist: ${asset}`);
  }
  const realAsset = safeRealPath(root, absolute, asset);
  if (!statSync(realAsset).isFile()) {
    throw new Error(`Convention asset must be a file: ${asset}`);
  }
  return realAsset;
}

function extractRuleBriefings(content: string, path: string): RuleBriefing[] {
  const lines = content.split(/\r?\n/);
  const briefings: RuleBriefing[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const heading = ruleHeadingPattern.exec(lines[index] ?? "");
    if (!heading) {
      continue;
    }
    let directive: string | undefined;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor] ?? "";
      if (/^#{1,6}\s+/.test(line)) {
        break;
      }
      const bullet = bulletPattern.exec(line);
      if (bullet) {
        directive = bullet[1];
        break;
      }
    }
    briefings.push({ id: heading[1], title: heading[2], directive, path });
  }
  return briefings;
}

function indexContent(
  resolvedModules: string[],
  moduleSources: Map<string, string[]>,
  moduleAssets: Map<string, string[]>,
  briefings: RuleBriefing[],
): string {
  const lines = [
    "# Installed conventions",
    "",
    "This directory is managed by `coding-tooling conventions`. Do not edit these snapshots directly.",
    "Repository-specific rules and exceptions belong in `AGENTS.md`.",
    "",
    "## Rule briefing",
    "",
    "Read this section first. Open the linked managed source when a rule is relevant, ambiguous, or needs its full context.",
    "",
  ];
  if (briefings.length === 0) {
    lines.push("No convention rules are installed.", "");
  } else {
    for (const briefing of briefings) {
      const directive = briefing.directive ? ` — ${briefing.directive}` : "";
      lines.push(
        `- **${briefing.id} — ${briefing.title}**${directive} ([details](${briefing.path}))`,
      );
    }
    lines.push("");
  }
  lines.push("## Installed modules", "");
  for (const module of resolvedModules) {
    lines.push(`### ${module}`, "");
    for (const path of moduleSources.get(module) ?? []) {
      lines.push(`- [${path}](${path})`);
    }
    lines.push("");
  }
  lines.push("## Companion configuration assets", "");
  const allAssets = resolvedModules.flatMap((module) => moduleAssets.get(module) ?? []);
  if (allAssets.length === 0) {
    lines.push("No companion configuration assets are installed.", "");
  } else {
    for (const module of resolvedModules) {
      const assets = moduleAssets.get(module) ?? [];
      if (!assets.length) {
        continue;
      }
      lines.push(`### ${module}`, "");
      for (const path of assets) {
        lines.push(`- [${path}](${path})`);
      }
      lines.push("");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function buildSnapshot(
  sourceRoot: string,
  registry: RegistryManifest,
  requestedModules: string[],
): Snapshot {
  const resolvedModules = resolveDependencies(registry, requestedModules);
  const files = new Map<string, string>();
  const moduleSources = new Map<string, string[]>();
  const moduleAssets = new Map<string, string[]>();
  const briefings: RuleBriefing[] = [];
  const seenRuleIds = new Set<string>();
  const installedConfigurations: InstalledConfiguration[] = [];

  for (const moduleName of resolvedModules) {
    const module = registry.modules[moduleName]!;
    const installedSources: string[] = [];
    const installedAssets: string[] = [];
    for (const source of module.sources) {
      for (const absolute of sourceFiles(sourceRoot, source)) {
        const sourcePath = relative(realpathSync(sourceRoot), absolute).split(sep).join("/");
        if (!isManagedPath(sourcePath)) {
          throw new Error(`Invalid convention source path: ${sourcePath}`);
        }
        const targetPath = `modules/${moduleName}/${sourcePath}`;
        const content = readFileSync(absolute, "utf8");
        files.set(targetPath, content);
        installedSources.push(targetPath);
        for (const briefing of extractRuleBriefings(content, targetPath)) {
          if (seenRuleIds.has(briefing.id)) {
            continue;
          }
          seenRuleIds.add(briefing.id);
          briefings.push(briefing);
        }
      }
    }
    for (const asset of module.assets ?? []) {
      const absolute = assetFile(sourceRoot, asset);
      const sourcePath = relative(realpathSync(sourceRoot), absolute).split(sep).join("/");
      if (!isManagedPath(sourcePath)) {
        throw new Error(`Invalid convention asset path: ${sourcePath}`);
      }
      const targetPath = `modules/${moduleName}/${sourcePath}`;
      files.set(targetPath, readFileSync(absolute, "utf8"));
      installedAssets.push(targetPath);
    }
    for (const configuration of module.configurations ?? []) {
      installedConfigurations.push({
        ...configuration,
        module: moduleName,
        path: `modules/${moduleName}/${configuration.path}`,
      });
    }
    moduleSources.set(moduleName, installedSources);
    moduleAssets.set(moduleName, installedAssets);
  }

  for (const configuration of installedConfigurations) {
    if (!seenRuleIds.has(configuration.rule)) {
      throw new Error(
        `Convention configuration references unknown installed rule: ${configuration.rule}`,
      );
    }
    if (!files.has(configuration.path)) {
      throw new Error(`Convention configuration asset was not installed: ${configuration.path}`);
    }
  }

  files.set(
    configurationManifestName,
    `${JSON.stringify({ schemaVersion: 1, configurations: installedConfigurations }, null, 2)}\n`,
  );
  files.set("index.md", indexContent(resolvedModules, moduleSources, moduleAssets, briefings));
  return { sourceRevision: revision(sourceRoot), requestedModules, resolvedModules, files };
}

function managedDestination(installRoot: string, path: string): string {
  if (!isManagedPath(path)) {
    throw new Error(`Invalid managed convention path: ${path}`);
  }
  const root = resolve(installRoot);
  const absolute = resolve(root, path);
  if (absolute === root || !absolute.startsWith(`${root}${sep}`)) {
    throw new Error(`Managed convention path escapes install root: ${path}`);
  }
  return absolute;
}

function materialize(root: string, snapshot: Snapshot): MaterializationResult {
  const installRoot = join(root, installDirectory);
  const desiredPaths = new Set(snapshot.files.keys());
  const removed: string[] = [];

  for (const absolute of walkFiles(installRoot, 20).sort()) {
    const path = relative(installRoot, absolute).split(sep).join("/");
    if (!isManagedPath(path) || desiredPaths.has(path)) {
      continue;
    }
    rmSync(absolute, { force: true });
    removed.push(path);
  }

  const hashes: Record<string, string> = {};
  const created: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const [path, content] of snapshot.files) {
    const absolute = managedDestination(installRoot, path);
    const reconciliation = reconcileTextFile(absolute, content);
    if (reconciliation === "created") {
      created.push(path);
    } else if (reconciliation === "changed") {
      changed.push(path);
    } else {
      unchanged.push(path);
    }
    hashes[path] = hash(content);
  }

  const lock: ConventionLock = {
    schemaVersion: 2,
    requestedModules: snapshot.requestedModules,
    resolvedModules: snapshot.resolvedModules,
    files: hashes,
  };
  const lockReconciliation = writeJson(join(root, lockName), lock);
  return { lock, created, changed, removed, unchanged, lockReconciliation };
}

function materializationData(result: MaterializationResult): Record<string, unknown> {
  const changed =
    result.created.length > 0 ||
    result.changed.length > 0 ||
    result.removed.length > 0 ||
    reconciliationChanged(result.lockReconciliation);
  return {
    changed,
    reconciliation: changed ? "changed" : "unchanged",
    created: result.created,
    changedFiles: result.changed,
    removed: result.removed,
    verified: result.unchanged,
    lockReconciliation: result.lockReconciliation,
  };
}

function currentFileHashes(root: string): Record<string, string> {
  const installRoot = join(root, installDirectory);
  if (!existsSync(installRoot)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const absolute of walkFiles(installRoot, 20).sort()) {
    const path = relative(installRoot, absolute).split(sep).join("/");
    if (!isManagedPath(path)) {
      continue;
    }
    result[path] = hash(readFileSync(absolute, "utf8"));
  }
  return result;
}

/** Name the drifted managed files and point at .gitignore when it hides a locked file. */
function cacheDriftMessage(
  root: string,
  drift: string[],
  expected: Record<string, string>,
  actual: Record<string, string>,
): string {
  const describe = (path: string) => {
    if (!(path in actual)) {
      return `${path} (missing)`;
    }
    return path in expected ? `${path} (changed)` : `${path} (not in lock)`;
  };
  const missing = drift
    .filter((path) => !(path in actual))
    .map((path) => `${installDirectory}/${path}`);
  const ignored = missing.length
    ? runCommand("git", ["check-ignore", "--no-index", ...missing], root)
        .stdout.split("\n")
        .filter(Boolean)
    : [];
  const shown = drift.slice(0, 5).map(describe).join(", ");
  const more = drift.length > 5 ? ` and ${drift.length - 5} more` : "";
  const hint = ignored.length
    ? `; .gitignore hides ${ignored.join(", ")}, so it was never committed: narrow the ignore pattern (e.g. anchor it with a leading /)`
    : "";
  return `Managed convention cache differs from conventions.lock.json: ${shown}${more}${hint}`;
}

function hashDiff(expected: Record<string, string>, actual: Record<string, string>): string[] {
  const paths = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  return [...paths].filter((path) => expected[path] !== actual[path]).sort();
}

function snapshotHashes(snapshot: Snapshot): Record<string, string> {
  return Object.fromEntries([...snapshot.files].map(([path, content]) => [path, hash(content)]));
}

function envelope(
  operation: ResultOperation,
  status: ResultStatus,
  started: number,
  data: Record<string, unknown>,
  diagnostics: Diagnostic[] = [],
): ResultEnvelope<Record<string, unknown>> {
  return {
    schemaVersion: 1,
    operation,
    status,
    durationMs: Date.now() - started,
    data,
    diagnostics,
  };
}

function sourceFor(options: RegistryOptions): { root: string; registry: RegistryManifest } {
  const source = resolveConventionSource({
    root: options.root,
    conventionsRoot: options.conventionsRoot,
    registryPath: options.registryPath,
  });
  if (!source) {
    throw new Error(
      "coding-agent-conventions is unavailable; provide --conventions-root or register a local checkout before init/add/diff/update",
    );
  }
  return { root: source.root, registry: loadRegistry(source.root) };
}

/** True when a repository commits only its module selection: no lock and no `.conventions/` copy. */
export function usesLiveConventions(root: string): boolean {
  return (
    loadConsumer(root) !== undefined &&
    !existsSync(join(root, lockName)) &&
    !existsSync(join(root, installDirectory))
  );
}

function liveCacheDirectory(): string {
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "coding-tooling",
    "conventions",
  );
}

/** Store a snapshot under its content digest, so concurrent runs share one complete directory. */
function materializeLive(snapshot: Snapshot): string {
  const digest = hash(JSON.stringify([snapshot.requestedModules, snapshotHashes(snapshot)]));
  const cache = liveCacheDirectory();
  const destination = join(cache, digest);
  if (existsSync(destination)) {
    return destination;
  }
  mkdirSync(cache, { recursive: true });
  const staging = mkdtempSync(join(cache, ".staging-"));
  try {
    materialize(staging, snapshot);
    renameSync(staging, destination);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (!existsSync(destination)) {
      throw error;
    }
  }
  return destination;
}

/**
 * Directory that holds the `.conventions/` tree and lock for a repository: the repository itself
 * when it commits a copy, otherwise a user cache built from the current shared source. Throws when
 * a live repository has no reachable source, so its rules are never silently skipped.
 */
export function conventionInstallRoot(root: string): string {
  if (!usesLiveConventions(root)) {
    return root;
  }
  const source = sourceFor({ root });
  return materializeLive(buildSnapshot(source.root, source.registry, loadConsumer(root)!.modules));
}

type AdoptionFileChange = {
  path: string;
  beforeSha256: string | null;
  afterSha256: string | null;
};

function adoptionFileHash(path: string): string | null {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return null;
  }
  if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error(`Unsafe convention adoption file: ${path}`);
  }
  return hash(readFileSync(path, "utf8"));
}

function adoptionCacheHashes(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  function visit(directory: string, depth: number): void {
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (!entry) {
      return;
    }
    if (!entry.isDirectory() || depth > 20) {
      throw new Error(`Unsafe convention adoption directory: ${directory}`);
    }
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (lstatSync(path).isDirectory()) {
        visit(path, depth + 1);
      } else {
        const key = relative(root, path).split(sep).join("/");
        if (!isManagedPath(key)) {
          throw new Error(`Unsafe managed path: ${key}`);
        }
        const digest = adoptionFileHash(path);
        if (digest === null) {
          throw new Error(`Managed file disappeared: ${key}`);
        }
        files[key] = digest;
      }
    }
  }
  visit(root, 0);
  return files;
}

export function prepareConventionAdoption(
  candidates: { id: string; modules: string[] }[],
  options: RegistryOptions,
) {
  const root = resolve(options.root);
  const manifestPath = join(root, manifestName);
  const lockPath = join(root, lockName);
  const manifestHash = adoptionFileHash(manifestPath);
  const lockHash = adoptionFileHash(lockPath);
  const installRoot = join(root, installDirectory);
  const current = adoptionCacheHashes(installRoot);
  const existing = loadConsumer(root);
  const lock = loadLock(root);
  const live = usesLiveConventions(root);
  if (manifestHash !== null && !live) {
    const raw = readJson<unknown>(manifestPath);
    if (
      !existing ||
      !isRecord(raw) ||
      Object.keys(raw).some((key) => !["schemaVersion", "registry", "modules"].includes(key)) ||
      !lock ||
      JSON.stringify(existing.modules) !== JSON.stringify(lock.requestedModules)
    ) {
      throw new Error(
        "Existing convention selection needs manual reconciliation: conventions.json must match the lock's requested modules",
      );
    }
    const drift = hashDiff(lock.files, current);
    if (drift.length > 0) {
      throw new Error(cacheDriftMessage(root, drift, lock.files, current));
    }
  } else if (!live && (lockHash !== null || lstatSync(installRoot, { throwIfNoEntry: false }))) {
    throw new Error("Existing convention cache has no owning manifest");
  }

  const source = sourceFor(options);
  const selected = existing?.modules ?? [];
  const resolved = resolveDependencies(source.registry, selected);
  const before: Record<string, string> = Object.fromEntries(
    Object.entries(current).map(([path, digest]) => [`${installDirectory}/${path}`, digest]),
  );
  if (manifestHash !== null) {
    before[manifestName] = manifestHash;
  }
  if (lockHash !== null) {
    before[lockName] = lockHash;
  }

  const groups = [...candidates, { id: "refresh-conventions", modules: [] }].flatMap(
    (candidate) => {
      const additions = candidate.modules.filter((module) => !resolved.includes(module));
      if (additions.length === 0 && (candidate.id !== "refresh-conventions" || !existing)) {
        return [];
      }
      const requested = resolveRequestedModules(source.registry, [...selected, ...additions]);
      const snapshot = buildSnapshot(source.root, source.registry, requested);
      const consumer: ConsumerManifest = {
        schemaVersion: 1,
        registry: "coding-agent-conventions",
        modules: requested,
      };
      const desiredLock: ConventionLock = {
        schemaVersion: 2,
        requestedModules: requested,
        resolvedModules: snapshot.resolvedModules,
        files: snapshotHashes(snapshot),
      };
      const after: Record<string, string> = live
        ? {}
        : Object.fromEntries(
            Object.entries(desiredLock.files).map(([path, digest]) => [
              `${installDirectory}/${path}`,
              digest,
            ]),
          );
      after[manifestName] =
        additions.length === 0 && manifestHash !== null
          ? manifestHash
          : hash(`${JSON.stringify(consumer, null, 2)}\n`);
      if (!live) {
        after[lockName] = hash(`${JSON.stringify(desiredLock, null, 2)}\n`);
      }
      const changes: AdoptionFileChange[] = hashDiff(before, after).map((path) => ({
        path,
        beforeSha256: before[path] ?? null,
        afterSha256: after[path] ?? null,
      }));
      if (changes.length === 0) {
        return [];
      }
      const preview = {
        id: candidate.id,
        additions,
        requestedModules: requested,
        resolvedModules: snapshot.resolvedModules,
        sourceRoot: source.root,
        sourceRevision: snapshot.sourceRevision,
        changes,
      };
      const enforcement = [...snapshot.files]
        .filter(([path]) => path.endsWith(".json"))
        .flatMap(([, content]) => {
          try {
            return [JSON.parse(content) as unknown];
          } catch {
            return [];
          }
        });
      return [
        {
          preview,
          enforcement,
          apply: () => {
            if (
              adoptionFileHash(manifestPath) !== manifestHash ||
              adoptionFileHash(lockPath) !== lockHash ||
              hashDiff(current, adoptionCacheHashes(installRoot)).length > 0
            ) {
              throw new Error("Convention destinations changed after planning");
            }
            if (live) {
              const manifestReconciliation = writeJson(manifestPath, consumer);
              return { changed: reconciliationChanged(manifestReconciliation), live: true };
            }
            for (const path of snapshot.files.keys()) {
              const destination = managedDestination(installRoot, path);
              adoptionFileHash(destination);
              let parent = dirname(destination);
              while (parent !== installRoot) {
                const entry = lstatSync(parent, { throwIfNoEntry: false });
                if (entry && !entry.isDirectory()) {
                  throw new Error(`Unsafe convention destination: ${parent}`);
                }
                parent = dirname(parent);
              }
            }
            const result = materialize(root, snapshot);
            if (additions.length > 0) {
              writeJson(manifestPath, consumer);
            }
            return materializationData(result);
          },
        },
      ];
    },
  );
  return {
    selected,
    installed: live ? resolved : (lock?.resolvedModules ?? []),
    resolved,
    authority: { root: source.root, ...authorityFreshness(source.root) },
    groups,
  };
}

export function conventionModuleReferences(sourceRoot: string, sourcePaths: string[]) {
  const registry = loadRegistry(sourceRoot);
  const requested = Object.entries(registry.modules)
    .filter(([, module]) =>
      module.sources.some((source) =>
        sourcePaths.some((path) => path === source || path.startsWith(`${source}/`)),
      ),
    )
    .map(([id]) => id);
  return resolveDependencies(registry, requested).map((id) => ({
    id,
    source: "registry/registry.json",
    sources: registry.modules[id]!.sources,
    dependencies: registry.modules[id]!.dependencies ?? [],
  }));
}

export function conventionRegistryCommand(
  action: "init" | "add" | "check" | "diff" | "update",
  modules: string[],
  options: RegistryOptions,
): ResultEnvelope<Record<string, unknown>> {
  const started = Date.now();
  const root = resolve(options.root);
  try {
    if (action === "check") {
      const consumer = loadConsumer(root);
      const lock = loadLock(root);
      if (!consumer) {
        return envelope("conventions-check", "failed", started, { root }, [
          {
            code: "conventions-manifest-missing",
            message: `${manifestName} is missing or invalid`,
          },
        ]);
      }
      if (usesLiveConventions(root)) {
        const source = sourceFor({ ...options, root });
        const snapshot = buildSnapshot(source.root, source.registry, consumer.modules);
        return envelope("conventions-check", "passed", started, {
          root,
          live: true,
          requestedModules: consumer.modules,
          resolvedModules: snapshot.resolvedModules,
          sourceRevision: snapshot.sourceRevision,
          index: join(materializeLive(snapshot), installDirectory, "index.md"),
          drift: [],
        });
      }
      if (!lock) {
        return envelope("conventions-check", "failed", started, { root }, [
          { code: "conventions-lock-missing", message: `${lockName} is missing or invalid` },
        ]);
      }
      const drift = hashDiff(lock.files, currentFileHashes(root));
      const selectionDrift =
        JSON.stringify(consumer.modules) !== JSON.stringify(lock.requestedModules);
      const diagnostics: Diagnostic[] = drift.map((path) => ({
        code: "conventions-managed-file-drift",
        message: `Managed convention file differs from the lock: ${path}`,
      }));
      if (selectionDrift) {
        diagnostics.push({
          code: "conventions-selection-drift",
          message: `${manifestName} module selection differs from ${lockName}`,
        });
      }
      return envelope(
        "conventions-check",
        diagnostics.length ? "failed" : "passed",
        started,
        {
          root,
          requestedModules: consumer.modules,
          resolvedModules: lock.resolvedModules,
          sourceRevision: lock.legacySourceRevision ?? null,
          drift,
        },
        diagnostics,
      );
    }

    const existing = loadConsumer(root);
    if (action === "init" && existing) {
      return envelope("conventions-init", "passed", started, {
        root,
        manifest: join(root, manifestName),
        modules: existing.modules,
        changed: false,
        reconciliation: "unchanged",
        unchanged: true,
      });
    }

    const source = sourceFor({ ...options, root });
    if (action === "init") {
      const requested = resolveRequestedModules(source.registry, modules, options.profile);
      const snapshot = buildSnapshot(source.root, source.registry, requested);
      const consumer: ConsumerManifest = {
        schemaVersion: 1,
        registry: "coding-agent-conventions",
        modules: requested,
      };
      const manifestReconciliation = writeJson(join(root, manifestName), consumer);
      return envelope("conventions-init", "passed", started, {
        root,
        modules: requested,
        profile: options.profile,
        resolvedModules: snapshot.resolvedModules,
        sourceRevision: snapshot.sourceRevision,
        changed: reconciliationChanged(manifestReconciliation),
        reconciliation: manifestReconciliation,
        manifestReconciliation,
      });
    }

    if (!existing) {
      return envelope(`conventions-${action}`, "failed", started, { root }, [
        {
          code: "conventions-manifest-missing",
          message: `Run coding-tooling conventions init before ${action}`,
        },
      ]);
    }

    const live = usesLiveConventions(root);
    if (action === "add") {
      const requested = resolveRequestedModules(
        source.registry,
        [...existing.modules, ...modules],
        options.profile,
      );
      const snapshot = buildSnapshot(source.root, source.registry, requested);
      const consumer: ConsumerManifest = { ...existing, modules: requested };
      if (live) {
        const reconciliation = writeJson(join(root, manifestName), consumer);
        return envelope("conventions-add", "passed", started, {
          root,
          live,
          requestedModules: requested,
          resolvedModules: snapshot.resolvedModules,
          sourceRevision: snapshot.sourceRevision,
          changed: reconciliationChanged(reconciliation),
          reconciliation,
          manifestReconciliation: reconciliation,
        });
      }
      const materialized = materialize(root, snapshot);
      const manifestReconciliation = writeJson(join(root, manifestName), consumer);
      const materialization = materializationData(materialized);
      const changed =
        materialization.changed === true || reconciliationChanged(manifestReconciliation);
      return envelope("conventions-add", "passed", started, {
        root,
        requestedModules: requested,
        resolvedModules: materialized.lock.resolvedModules,
        sourceRevision: snapshot.sourceRevision,
        ...materialization,
        changed,
        reconciliation: changed ? "changed" : "unchanged",
        manifestReconciliation,
      });
    }

    const snapshot = buildSnapshot(source.root, source.registry, existing.modules);
    if (live) {
      return envelope(`conventions-${action}`, "passed", started, {
        root,
        live,
        requestedModules: existing.modules,
        resolvedModules: snapshot.resolvedModules,
        sourceRevision: snapshot.sourceRevision,
        changed: action === "diff" ? [] : false,
        ...(action === "diff" ? { updateAvailable: false } : { reconciliation: "unchanged" }),
      });
    }
    if (action === "diff") {
      const desiredHashes = snapshotHashes(snapshot);
      const changed = hashDiff(desiredHashes, currentFileHashes(root));
      const lock = loadLock(root);
      const cacheMetadataDrift = lock
        ? hashDiff(desiredHashes, lock.files)
        : Object.keys(desiredHashes).sort();
      const lockMetadataDrift: string[] = [];
      if (!lock) {
        lockMetadataDrift.push("lock");
      } else {
        if (lock.schemaVersion !== 2) {
          lockMetadataDrift.push("schemaVersion");
        }
        if (JSON.stringify(lock.requestedModules) !== JSON.stringify(snapshot.requestedModules)) {
          lockMetadataDrift.push("requestedModules");
        }
        if (JSON.stringify(lock.resolvedModules) !== JSON.stringify(snapshot.resolvedModules)) {
          lockMetadataDrift.push("resolvedModules");
        }
        if (cacheMetadataDrift.length > 0) {
          lockMetadataDrift.push("files");
        }
      }
      return envelope("conventions-diff", "passed", started, {
        root,
        cacheSchemaVersion: lock?.schemaVersion,
        installedRevision: lock?.legacySourceRevision ?? null,
        availableRevision: snapshot.sourceRevision,
        changed,
        cacheMetadataDrift,
        lockMetadataDrift,
        updateAvailable: changed.length > 0 || lockMetadataDrift.length > 0,
      });
    }

    const materialized = materialize(root, snapshot);
    return envelope("conventions-update", "passed", started, {
      root,
      requestedModules: existing.modules,
      resolvedModules: materialized.lock.resolvedModules,
      sourceRevision: snapshot.sourceRevision,
      ...materializationData(materialized),
    });
  } catch (error) {
    return envelope(`conventions-${action}`, "error", started, { root }, [
      {
        code: "conventions-registry-error",
        message: error instanceof Error ? error.message : String(error),
      },
    ]);
  }
}
