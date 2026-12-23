import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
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
import { reconcileTextFile, reconciliationChanged } from "./reconciliation.ts";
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

type RegistryOptions = {
  root: string;
  conventionsRoot?: string;
  registryPath?: string;
  profile?: string;
};

type InstalledConfiguration = RegistryConfiguration & { module: string; path: string };

type Snapshot = {
  sourceRevision: string;
  resolvedModules: string[];
  files: Map<string, string>;
};

type RuleBriefing = {
  id: string;
  title: string;
  directive?: string;
  path: string;
};

const manifestName = "conventions.json";
/** What a committed copy of the rules consists of; `check` rejects it. */
const committedCopyPaths = [".conventions", "conventions.lock.json"];
const configurationManifestName = "configurations.json";
const moduleNamePattern = /^[a-z0-9][a-z0-9-]*$/;
const ruleIdPattern = /^[A-Z][A-Z0-9-]*-\d+$/;
const ruleHeadingPattern = /^##\s+([A-Z][A-Z0-9-]*-\d+)\s+—\s+(.+?)\s*$/;
const bulletPattern = /^\s*[-*]\s+(.+?)\s*$/;
const supportedConfigurationCapabilities = new Set<Capability>(["lint", "format:check"]);

function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function manifestContent(modules: string[]): string {
  const manifest: ConsumerManifest = {
    schemaVersion: 1,
    registry: "coding-agent-conventions",
    modules,
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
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
 * is behind its last-fetched upstream would silently apply older rules.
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
    "`coding-tooling` generated this directory from the current `coding-agent-conventions` source. Do not edit it.",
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
  return { sourceRevision: revision(sourceRoot), resolvedModules, files };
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
      "coding-agent-conventions is unavailable; provide --conventions-root or register a local checkout",
    );
  }
  return { root: source.root, registry: loadRegistry(source.root) };
}

function conventionCacheDirectory(): string {
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "coding-tooling",
    "conventions",
  );
}

/** Store a snapshot under its content digest, so concurrent runs share one complete directory. */
function materialize(snapshot: Snapshot): string {
  const cache = conventionCacheDirectory();
  const destination = join(cache, hash(JSON.stringify([...snapshot.files])));
  if (existsSync(destination)) {
    return destination;
  }
  mkdirSync(cache, { recursive: true });
  const staging = mkdtempSync(join(cache, ".staging-"));
  try {
    for (const [path, content] of snapshot.files) {
      const file = join(staging, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    renameSync(staging, destination);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (!existsSync(destination)) {
      throw error;
    }
  }
  return destination;
}

/** The module selection, or undefined without a `conventions.json`. An unusable file is an error. */
function selection(root: string): ConsumerManifest | undefined {
  const consumer = loadConsumer(root);
  if (!consumer && existsSync(join(root, manifestName))) {
    throw new Error(`${manifestName} is invalid, so its rules cannot be applied`);
  }
  return consumer;
}

/**
 * Cache directory with the current rules (`index.md`, `configurations.json`, `modules/`) that a
 * repository selects, or undefined when it has no `conventions.json` and therefore no rules. Throws
 * when that file is invalid or the shared source is unreachable, so rules are never silently skipped.
 */
export function conventionInstallRoot(root: string): string | undefined {
  const consumer = selection(root);
  if (!consumer) {
    return undefined;
  }
  const source = sourceFor({ root });
  return materialize(buildSnapshot(source.root, source.registry, consumer.modules));
}

/** Modules a repository selects including their dependencies; same failure rules as above. */
export function resolvedConventionModules(root: string): string[] {
  const consumer = selection(root);
  return consumer ? resolveDependencies(sourceFor({ root }).registry, consumer.modules) : [];
}

function manifestHash(path: string): string | null {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return null;
  }
  if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error(`Unsafe convention adoption file: ${path}`);
  }
  return hash(readFileSync(path, "utf8"));
}

export function prepareConventionAdoption(
  candidates: { id: string; modules: string[] }[],
  options: RegistryOptions,
) {
  const root = resolve(options.root);
  const manifestPath = join(root, manifestName);
  const beforeSha256 = manifestHash(manifestPath);
  const existing = loadConsumer(root);
  if (beforeSha256 !== null) {
    const raw = readJson<unknown>(manifestPath);
    if (
      !existing ||
      !isRecord(raw) ||
      Object.keys(raw).some((key) => !["schemaVersion", "registry", "modules"].includes(key))
    ) {
      throw new Error(
        `Existing convention selection needs manual reconciliation: ${manifestName} is invalid or has unknown fields`,
      );
    }
  }

  const source = sourceFor(options);
  const selected = existing?.modules ?? [];
  const resolved = resolveDependencies(source.registry, selected);
  const groups = candidates.flatMap((candidate) => {
    const additions = candidate.modules.filter((module) => !resolved.includes(module));
    if (additions.length === 0) {
      return [];
    }
    const requested = resolveRequestedModules(source.registry, [...selected, ...additions]);
    const snapshot = buildSnapshot(source.root, source.registry, requested);
    const content = manifestContent(requested);
    const preview = {
      id: candidate.id,
      additions,
      requestedModules: requested,
      resolvedModules: snapshot.resolvedModules,
      sourceRoot: source.root,
      sourceRevision: snapshot.sourceRevision,
      changes: [{ path: manifestName, beforeSha256, afterSha256: hash(content) }],
    };
    const enforcement = [...snapshot.files]
      .filter(([path]) => path.endsWith(".json"))
      .flatMap(([, text]) => {
        try {
          return [JSON.parse(text) as unknown];
        } catch {
          return [];
        }
      });
    return [
      {
        preview,
        enforcement,
        apply: () => {
          if (manifestHash(manifestPath) !== beforeSha256) {
            throw new Error(`${manifestName} changed after planning`);
          }
          return { changed: reconciliationChanged(reconcileTextFile(manifestPath, content)) };
        },
      },
    ];
  });
  return {
    selected,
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
  action: "init" | "add" | "check",
  modules: string[],
  options: RegistryOptions,
): ResultEnvelope<Record<string, unknown>> {
  const started = Date.now();
  const root = resolve(options.root);
  const manifestPath = join(root, manifestName);
  try {
    const existing = loadConsumer(root);
    if (action === "check") {
      if (!existing) {
        return envelope("conventions-check", "failed", started, { root }, [
          {
            code: "conventions-manifest-missing",
            message: `${manifestName} is missing or invalid`,
          },
        ]);
      }
      const copies = committedCopyPaths.filter((path) => existsSync(join(root, path)));
      if (copies.length > 0) {
        return envelope("conventions-check", "failed", started, { root }, [
          {
            code: "conventions-copy-committed",
            message: `Found ${copies.join(" and ")}. Delete ${committedCopyPaths.join(" and ")}: the rules are read from the coding-agent-conventions source`,
          },
        ]);
      }
      const source = sourceFor({ ...options, root });
      const snapshot = buildSnapshot(source.root, source.registry, existing.modules);
      return envelope("conventions-check", "passed", started, {
        root,
        requestedModules: existing.modules,
        resolvedModules: snapshot.resolvedModules,
        sourceRevision: snapshot.sourceRevision,
        index: join(materialize(snapshot), "index.md"),
      });
    }

    if (action === "init" && existing) {
      return envelope("conventions-init", "passed", started, {
        root,
        manifest: manifestPath,
        modules: existing.modules,
        changed: false,
        reconciliation: "unchanged",
        unchanged: true,
      });
    }
    if (action === "add" && !existing) {
      return envelope("conventions-add", "failed", started, { root }, [
        {
          code: "conventions-manifest-missing",
          message: "Run coding-tooling conventions init before add",
        },
      ]);
    }

    const source = sourceFor({ ...options, root });
    const requested = resolveRequestedModules(
      source.registry,
      [...(existing?.modules ?? []), ...modules],
      options.profile,
    );
    const snapshot = buildSnapshot(source.root, source.registry, requested);
    const reconciliation = reconcileTextFile(manifestPath, manifestContent(requested));
    return envelope(`conventions-${action}`, "passed", started, {
      root,
      ...(action === "init"
        ? { modules: requested, profile: options.profile }
        : { requestedModules: requested }),
      resolvedModules: snapshot.resolvedModules,
      sourceRevision: snapshot.sourceRevision,
      changed: reconciliationChanged(reconciliation),
      reconciliation,
      manifestReconciliation: reconciliation,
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
