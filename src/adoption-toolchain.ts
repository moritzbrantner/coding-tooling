import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { digest, regularFile } from "./adoption-instructions.ts";
import {
  requiredConventionPackageTools,
  type ConventionPackageTool,
} from "./convention-enforcement.ts";
import type { Component, Diagnostic } from "./model.ts";

type PackageManifest = {
  packageManager?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
};

type ToolchainTool = ConventionPackageTool | "oxfmt";

export type ToolchainEdit = { path: string; beforeSha256: string; after: string; reason: string };
export type ToolchainInstall = { path: string; command: string[] };

/** Binaries the tools install; oxlint resolves `tsgolint` for type-aware rules. */
const toolBinaries: Record<ToolchainTool, string> = {
  oxlint: "oxlint",
  "oxlint-tsgolint": "tsgolint",
  oxfmt: "oxfmt",
};

const toolScripts: Record<string, Record<string, string>> = {
  oxlint: { lint: "oxlint .", "lint:fix": "oxlint --fix ." },
  oxfmt: { "format:check": "oxfmt --check .", "format:write": "oxfmt ." },
};

/** coding-tooling's own exact, validated versions of the convention tools. */
function knownGoodVersions(): Record<ToolchainTool, string> {
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
  ) as PackageManifest;
  const versions = manifest.devDependencies ?? {};
  const version = (tool: ToolchainTool) => {
    const value = versions[tool];
    if (typeof value !== "string" || !/^\d+\.\d+\.\d+/.test(value)) {
      throw new Error(`coding-tooling does not pin an exact ${tool} version`);
    }
    return value;
  };
  return {
    oxlint: version("oxlint"),
    "oxlint-tsgolint": version("oxlint-tsgolint"),
    oxfmt: version("oxfmt"),
  };
}

function readManifest(path: string): PackageManifest | undefined {
  const content = regularFile(path);
  if (typeof content !== "string") {
    return undefined;
  }
  try {
    const value = JSON.parse(content) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as PackageManifest)
      : undefined;
  } catch {
    return undefined;
  }
}

function declares(manifest: PackageManifest | undefined, tool: string): boolean {
  return Boolean(manifest?.devDependencies?.[tool] ?? manifest?.dependencies?.[tool]);
}

function installed(directories: string[], tool: ToolchainTool): boolean {
  return directories.some((directory) =>
    existsSync(join(directory, "node_modules", ".bin", toolBinaries[tool])),
  );
}

/** The repository's own install command, so the lockfile (or its deliberate absence) is kept. */
function installCommand(directory: string, manifest: PackageManifest): string[] {
  const has = (name: string) => existsSync(join(directory, name));
  if (has("bun.lock") || has("bun.lockb")) {
    return ["bun", "install"];
  }
  if (has("pnpm-lock.yaml")) {
    return ["pnpm", "install"];
  }
  if (has("yarn.lock")) {
    return ["yarn", "install"];
  }
  if (has("package-lock.json")) {
    return ["npm", "install"];
  }
  const manager = typeof manifest.packageManager === "string" ? manifest.packageManager : "";
  return manager.startsWith("bun@") ? ["bun", "install"] : ["npm", "install", "--no-package-lock"];
}

function sortedRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    // oxlint-disable-next-line unicorn/no-array-sort -- fresh array from Object.entries.
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}

/**
 * Plan the package changes that make convention tools available where CI installs them: exact
 * devDependencies in the package that owns installation (the workspace root when there is one),
 * conventional lint/format scripts where a package has none, and the repository's install command.
 */
export function planToolchain(
  root: string,
  components: Component[],
  candidates: unknown[],
): {
  edits: ToolchainEdit[];
  installs: ToolchainInstall[];
  tools: Record<string, ToolchainTool[]>;
  review: Diagnostic[];
} {
  const review: Diagnostic[] = [];
  const required = requiredConventionPackageTools(root, components, candidates);
  const rootManifest = readManifest(join(root, "package.json"));
  const pending = new Map<string, { manifest: PackageManifest; add: Set<ToolchainTool> }>();
  const installs = new Map<string, ToolchainInstall>();
  const tools: Record<string, ToolchainTool[]> = {};
  let versions: Record<ToolchainTool, string> | undefined;

  for (const [component, needed] of required) {
    const directory = component.path === "." ? root : join(root, component.path);
    const manifest = readManifest(join(directory, "package.json"));
    if (!manifest) {
      continue;
    }
    const wanted: ToolchainTool[] = [...needed];
    const scripts = manifest.scripts ?? {};
    if (component.path === "." && typeof scripts["format:check"] !== "string") {
      wanted.push("oxfmt");
    }
    if (typeof scripts.lint === "string" && !/\boxlint\b/.test(scripts.lint)) {
      review.push({
        code: "adoption-toolchain-other-linter",
        path: component.path === "." ? "package.json" : `${component.path}/package.json`,
        message: `The lint script runs another linter (${scripts.lint}); convention oxlint rules run separately until the package migrates to oxlint`,
      });
    }
    const owner = rootManifest ? "." : component.path;
    const ownerDirectory = owner === "." ? root : join(root, owner);
    const ownerManifest = owner === "." && rootManifest ? rootManifest : manifest;
    const undeclared = wanted.filter(
      (tool) => !declares(manifest, tool) && !declares(rootManifest, tool),
    );
    const uninstalled = wanted.filter((tool) => !installed([directory, root], tool));
    if (undeclared.length) {
      const entry = pending.get(owner) ?? { manifest: ownerManifest, add: new Set() };
      for (const tool of undeclared) {
        entry.add.add(tool);
      }
      pending.set(owner, entry);
    }
    if (undeclared.length || uninstalled.length) {
      tools[component.path] = [...new Set([...undeclared, ...uninstalled])];
      installs.set(owner, {
        path: owner,
        command: installCommand(ownerDirectory, ownerManifest),
      });
    }
  }

  const edits: ToolchainEdit[] = [];
  for (const [owner, { manifest, add }] of pending) {
    versions ??= knownGoodVersions();
    const path = owner === "." ? "package.json" : `${owner}/package.json`;
    const before = regularFile(join(root, path));
    if (typeof before !== "string") {
      continue;
    }
    const devDependencies: Record<string, unknown> = { ...manifest.devDependencies };
    for (const tool of add) {
      devDependencies[tool] = versions[tool];
    }
    const scripts: Record<string, unknown> = { ...manifest.scripts };
    // An existing lint script owns linting; do not add an oxlint fixer beside another linter.
    const existingLint = typeof manifest.scripts?.lint === "string";
    for (const tool of add) {
      for (const [name, command] of Object.entries(toolScripts[tool] ?? {})) {
        if (!(name in scripts) && !(name === "lint:fix" && existingLint)) {
          scripts[name] = command;
        }
      }
    }
    const next = {
      ...manifest,
      ...(Object.keys(scripts).length ? { scripts } : {}),
      devDependencies: sortedRecord(devDependencies),
    };
    edits.push({
      path,
      beforeSha256: digest(before),
      after: `${JSON.stringify(next, null, 2)}\n`,
      // oxlint-disable-next-line unicorn/no-array-sort -- fresh array from a Set.
      reason: `Declare convention tools ${[...add].sort().join(", ")} (exact versions validated by coding-tooling) where CI installs dependencies`,
    });
  }
  return { edits, installs: [...installs.values()], tools, review };
}
