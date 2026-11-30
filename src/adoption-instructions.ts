import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";

import type { Component, Diagnostic } from "./model.ts";
import { readJson, relativePosix, runCommand, walkFiles } from "./shared.ts";

/**
 * Deterministic inventory of repository instruction files (REPO-022) for `adoption plan`.
 *
 * Everything reported here is mechanical evidence: literal line matches, file existence and
 * manifest facts. Semantic judgments (whether a duplicate is intended, where prose belongs)
 * are surfaced as review diagnostics and never resolved automatically.
 */

export const ADAPTER = "@AGENTS.md\n";
const MANIFEST_DEPTH = 4;
const INSTRUCTION_DEPTH = 16;
const MIN_DUPLICATE_LENGTH = 24;
const MIN_SHARED_RULE_LENGTH = 40;
const CANONICAL_CONTEXT = ["CONTEXT.md", "docs/domain", "docs/adr", "docs/specs", "docs/decisions"];

export type InstructionEdit = {
  path: string;
  beforeSha256: string | null;
  after: string;
  reason: string;
  provenance?: { path: string; sha256: string | null }[];
};

export type InstructionLine = { line: number; text: string; normalized: string };

export type InstructionFile = {
  path: string;
  scope: string;
  name: "AGENTS.md" | "CLAUDE.md";
  sha256: string;
  role: "authority" | "adapter" | "substantive-claude" | "import-mismatch";
  tracked: boolean | null;
  dirty: boolean;
  lines: InstructionLine[];
  content: string;
};

export type Boundary = {
  scope: string;
  manifests: { path: string; kind: "package" | "crate"; name: string | null; sha256: string }[];
  validation: string[][];
};

export type InstructionInventory = {
  files: InstructionFile[];
  boundaries: Boundary[];
  canonicalContext: { path: string; linkedFrom: string[] }[];
  review: Diagnostic[];
  unsafeManifest: boolean;
  /** Instruction paths that exist but are not single-link regular files; never edited. */
  unsafePaths: string[];
  git: { available: boolean; dirty: string[] };
};

/** Fresh, de-duplicated, ordered copy (ES2022 target has no toSorted). */
export function sortedUnique(values: Iterable<string>): string[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- Sorts a fresh copy.
  return [...new Set(values)].sort();
}

function byPath<T extends { path: string }>(values: T[]): T[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- Sorts a fresh copy.
  return [...values].sort((left, right) => left.path.localeCompare(right.path));
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function editable(file: InstructionFile | undefined): boolean {
  return !file || (file.tracked !== false && !file.dirty);
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function scopeOf(path: string): string {
  const directory = posix.dirname(path);
  return directory === "" ? "." : directory;
}

export function ancestorScope(parent: string, child: string): boolean {
  return parent !== child && (parent === "." || child.startsWith(`${parent}/`));
}

function scopePath(scope: string, name: string): string {
  return scope === "." ? name : `${scope}/${name}`;
}

/** Directories between the repository root and `directory` must be real, and not nested checkouts. */
export function safeScope(root: string, directory: string): boolean {
  let current = directory;
  while (current !== root) {
    if (
      !lstatSync(current, { throwIfNoEntry: false })?.isDirectory() ||
      lstatSync(join(current, ".git"), { throwIfNoEntry: false })
    ) {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
  return true;
}

/** Current content of a single-link regular file, `null` when absent, or `unsafe` otherwise. */
export function regularFile(path: string): string | null | "unsafe" {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return null;
  }
  if (!entry.isFile() || entry.nlink !== 1) {
    return "unsafe";
  }
  return readFileSync(path, "utf8");
}

export function normalizeLine(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Non-blank, non-heading lines outside fenced code blocks; `@` imports excluded. */
export function substantiveLines(content: string): InstructionLine[] {
  const lines: InstructionLine[] = [];
  let fenced = false;
  for (const [index, raw] of content.split("\n").entries()) {
    const trimmed = raw.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !trimmed || /^#{1,6}\s/.test(trimmed) || /^@\S+$/.test(trimmed)) {
      continue;
    }
    lines.push({ line: index + 1, text: raw, normalized: normalizeLine(raw) });
  }
  return lines;
}

function claudeRole(content: string): InstructionFile["role"] {
  if (content.trim() === "@AGENTS.md") {
    return "adapter";
  }
  const imports = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^@\S+$/.test(line));
  if (substantiveLines(content).length === 0 && imports.some((line) => line !== "@AGENTS.md")) {
    return "import-mismatch";
  }
  return "substantive-claude";
}

function gitState(root: string): { available: boolean; tracked: Set<string>; dirty: Set<string> } {
  const tracked = runCommand("git", ["-C", root, "ls-files", "-z"]);
  const status = runCommand("git", [
    "-C",
    root,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  const prefix = runCommand("git", ["-C", root, "rev-parse", "--show-prefix"]);
  if (tracked.status !== 0 || status.status !== 0 || prefix.status !== 0) {
    return { available: false, tracked: new Set(), dirty: new Set() };
  }
  // Porcelain status paths are relative to the git top level; ls-files paths to `root`.
  const base = prefix.stdout.trim();
  const local = (path: string) => (path.startsWith(base) ? path.slice(base.length) : "");
  const dirty = new Set<string>();
  const entries = status.stdout.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.length < 4) {
      continue;
    }
    dirty.add(local(entry.slice(3)));
    // Renames and copies carry the original path as a second NUL-separated field.
    if (/^[RC]/.test(entry)) {
      dirty.add(local(entries[++index] ?? ""));
    }
  }
  return {
    available: true,
    tracked: new Set(tracked.stdout.split("\0").filter(Boolean)),
    dirty,
  };
}

function crateName(content: string): string | null {
  const section = /^\s*\[package\]\s*(?:#.*)?$/m.exec(content);
  if (!section) {
    return null;
  }
  const rest = content.slice(section.index + section[0].length);
  const end = rest.search(/^\s*\[/m);
  const body = end === -1 ? rest : rest.slice(0, end);
  return /^\s*name\s*=\s*"([^"]+)"/m.exec(body)?.[1] ?? "";
}

function boundaryValidation(
  scope: string,
  manifests: Boundary["manifests"],
  components: Component[],
): string[][] {
  const component = components.find((candidate) => candidate.path === scope);
  if (component) {
    const commands = Object.entries(component.capabilities)
      .filter(([capability]) => !capability.includes(":") || capability === "format:check")
      // oxlint-disable-next-line unicorn/no-array-sort -- Sort a fresh entry list under ES2022.
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, command]) => command ?? []);
    if (commands.length) {
      return commands;
    }
  }
  const crate = manifests.find((manifest) => manifest.kind === "crate" && manifest.name);
  if (crate?.name) {
    return [
      ["cargo", "test", "-p", crate.name],
      ["cargo", "clippy", "-p", crate.name, "--all-targets"],
    ];
  }
  return [];
}

function referenceTargets(
  file: InstructionFile,
): { line: number; target: string; kind: "link" | "import" }[] {
  const references: { line: number; target: string; kind: "link" | "import" }[] = [];
  let fenced = false;
  for (const [index, raw] of file.content.split("\n").entries()) {
    const trimmed = raw.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      continue;
    }
    const imported = /^@(\S+)$/.exec(trimmed)?.[1];
    if (imported) {
      references.push({ line: index + 1, target: imported, kind: "import" });
    }
    for (const match of raw.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const target = match[1]!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) {
        continue;
      }
      references.push({ line: index + 1, target, kind: "link" });
    }
  }
  return references;
}

/** Resolve a markdown link or import against its file; `null` when it escapes the repository. */
function resolveReference(file: InstructionFile, target: string): string | null {
  const withoutFragment = decodeURI(target.replace(/[?#].*$/, ""));
  if (!withoutFragment) {
    return file.path;
  }
  const joined = withoutFragment.startsWith("/")
    ? posix.normalize(withoutFragment.slice(1))
    : posix.normalize(posix.join(file.scope, withoutFragment));
  if (joined === ".." || joined.startsWith("../") || posix.isAbsolute(joined)) {
    return null;
  }
  return joined === "" ? "." : joined;
}

type ConventionLine = { ruleId: string; source: string };

/** Literal convention lines keyed by normalized text, attributed to the nearest preceding rule. */
export function conventionLineIndex(
  texts: { path: string; content: string }[],
): Map<string, ConventionLine> {
  const index = new Map<string, ConventionLine>();
  for (const { path, content } of texts) {
    let ruleId: string | null = null;
    for (const raw of content.split("\n")) {
      const heading = /^#{2,3}\s+([A-Z][A-Z0-9]*-\d+)\b/.exec(raw.trim());
      if (heading) {
        ruleId = heading[1]!;
      } else if (/^#{1,2}\s/.test(raw.trim())) {
        ruleId = null;
      }
      if (!ruleId) {
        continue;
      }
      const normalized = normalizeLine(raw.replace(/^#{1,6}\s+/, ""));
      if (normalized.length >= MIN_SHARED_RULE_LENGTH && !index.has(normalized)) {
        index.set(normalized, { ruleId, source: path });
      }
    }
  }
  return index;
}

export function inventoryInstructions(
  root: string,
  components: Component[],
  conventionLines: Map<string, ConventionLine>,
): InstructionInventory {
  const review: Diagnostic[] = [];
  const git = gitState(root);
  let unsafeManifest = false;
  const manifestsByScope = new Map<string, Boundary["manifests"]>();
  const instructionPaths: string[] = [];

  const files = walkFiles(root, INSTRUCTION_DEPTH, {
    onTruncatedDirectory: (path) =>
      review.push({
        code: "adoption-discovery-bounded",
        path: relativePosix(root, path),
        message: "Instruction discovery reached its depth bound; deeper scopes are not inventoried",
      }),
  });
  // oxlint-disable-next-line unicorn/no-array-sort -- walkFiles returns a fresh array.
  for (const file of files.sort()) {
    const path = relativePosix(root, file);
    if (path.startsWith(".conventions/")) {
      continue;
    }
    const name = basename(file);
    const depth = path.split("/").length - 1;
    const manifest = (name === "package.json" || name === "Cargo.toml") && depth <= MANIFEST_DEPTH;
    if (!manifest && name !== "AGENTS.md" && name !== "CLAUDE.md") {
      continue;
    }
    if (
      !safeScope(root, dirname(file)) ||
      (manifest && !lstatSync(file, { throwIfNoEntry: false })?.isFile())
    ) {
      unsafeManifest ||= manifest;
      review.push({
        code: "adoption-unsafe-scope",
        path,
        message:
          "Nested checkout, symlinked directory or unsafe manifest has unknown ownership; excluded from adoption",
      });
      continue;
    }
    if (!manifest) {
      instructionPaths.push(path);
      continue;
    }
    const content = readFileSync(file, "utf8");
    const scope = scopeOf(path);
    let entry: Boundary["manifests"][number] | undefined;
    if (name === "Cargo.toml") {
      const crate = crateName(content);
      if (crate !== null) {
        entry = { path, kind: "crate", name: crate || null, sha256: digest(content) };
      }
    } else {
      const parsed = readJson<unknown>(file);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const packageName = (parsed as { name?: unknown }).name;
        entry = {
          path,
          kind: "package",
          name: typeof packageName === "string" ? packageName : null,
          sha256: digest(content),
        };
      }
    }
    if (entry) {
      manifestsByScope.set(scope, [...(manifestsByScope.get(scope) ?? []), entry]);
    }
  }

  const inventory: InstructionFile[] = [];
  const unsafePaths: string[] = [];
  for (const path of instructionPaths) {
    const content = regularFile(join(root, path));
    if (content === "unsafe" || content === null) {
      unsafePaths.push(path);
      review.push({
        code: "adoption-unsafe-instructions",
        path,
        message: "Symlinked or hard-linked instruction file; no edits are proposed for it",
      });
      continue;
    }
    const name = basename(path) as InstructionFile["name"];
    inventory.push({
      path,
      scope: scopeOf(path),
      name,
      sha256: digest(content),
      role: name === "AGENTS.md" ? "authority" : claudeRole(content),
      tracked: git.available ? git.tracked.has(path) : null,
      dirty: git.dirty.has(path),
      lines: substantiveLines(content),
      content,
    });
  }

  const boundaries: Boundary[] = [...manifestsByScope.entries()]
    // oxlint-disable-next-line unicorn/no-array-sort -- Sort a fresh entry list under ES2022.
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([scope, manifests]) => ({
      scope,
      manifests,
      validation: boundaryValidation(scope, manifests, components),
    }));

  const canonicalContext = CANONICAL_CONTEXT.filter((path) =>
    lstatSync(join(root, path), { throwIfNoEntry: false }),
  ).map((path) => ({ path, linkedFrom: [] as string[] }));

  findingsFor(root, inventory, boundaries, canonicalContext, conventionLines, review);
  return {
    files: inventory,
    boundaries,
    canonicalContext,
    review,
    unsafeManifest,
    unsafePaths,
    git: { available: git.available, dirty: sortedUnique([...git.dirty].filter(Boolean)) },
  };
}

function findingsFor(
  root: string,
  files: InstructionFile[],
  boundaries: Boundary[],
  canonicalContext: { path: string; linkedFrom: string[] }[],
  conventionLines: Map<string, ConventionLine>,
  review: Diagnostic[],
): void {
  const boundaryScopes = new Set(boundaries.map((boundary) => boundary.scope));

  if (!files.some((file) => file.path === "AGENTS.md")) {
    review.push({
      code: "adoption-root-agents-missing",
      path: "AGENTS.md",
      message:
        "No root AGENTS.md; author repository-wide invariants, ownership and validation gates explicitly",
    });
  }

  for (const file of files) {
    if (file.tracked === false) {
      review.push({
        code: "adoption-instruction-untracked",
        path: file.path,
        message:
          "Instruction file is not tracked by git; its ownership is unknown and it is not edited",
      });
    }
    if (file.dirty) {
      review.push({
        code: "adoption-instruction-dirty",
        path: file.path,
        message:
          "Instruction file has uncommitted changes; commit or discard them before migrating it",
      });
    }
    if (file.name === "AGENTS.md" && file.scope !== "." && !boundaryScopes.has(file.scope)) {
      review.push({
        code: "adoption-scope-unevidenced",
        path: file.path,
        message:
          "Nested AGENTS.md without package or crate manifest evidence; confirm it marks a meaningful boundary",
      });
    }
    if (file.role === "import-mismatch") {
      review.push({
        code: "adoption-claude-import-mismatch",
        path: file.path,
        message: "CLAUDE.md imports something other than its colocated AGENTS.md",
      });
    }
    for (const reference of referenceTargets(file)) {
      const resolved = resolveReference(file, reference.target);
      const label = `${file.path}:${reference.line}`;
      if (resolved === null) {
        review.push({
          code: "adoption-instruction-reference-outside",
          path: label,
          message: `${reference.kind === "import" ? "Import" : "Link"} leaves the repository: ${reference.target}`,
        });
        continue;
      }
      if (!lstatSync(join(root, resolved), { throwIfNoEntry: false })) {
        review.push({
          code: "adoption-instruction-reference-broken",
          path: label,
          message: `${reference.kind === "import" ? "Import" : "Link"} target does not exist: ${reference.target}`,
        });
        continue;
      }
      for (const context of canonicalContext) {
        if (resolved === context.path || resolved.startsWith(`${context.path}/`)) {
          context.linkedFrom.push(file.path);
        }
      }
    }

    // A code-span path such as `CONTEXT.md` or `docs/adr/` is an explicit pointer too.
    for (const [, span] of file.content.matchAll(/`([^`\s]+)`/g)) {
      const target = posix.normalize(posix.join(file.scope, span.replace(/\/$/, "")));
      for (const context of canonicalContext) {
        if (target === context.path || target.startsWith(`${context.path}/`)) {
          context.linkedFrom.push(file.path);
        }
      }
    }

    for (const line of file.lines) {
      const rule = conventionLines.get(line.normalized);
      if (rule) {
        review.push({
          code: "adoption-shared-rule-copy",
          path: `${file.path}:${line.line}`,
          message: `Literal copy of shared convention ${rule.ruleId} (${rule.source}); select the module and reference the rule instead`,
        });
      }
    }
  }

  for (const context of canonicalContext) {
    context.linkedFrom = sortedUnique(context.linkedFrom);
    if (context.linkedFrom.length === 0) {
      review.push({
        code: "adoption-canonical-context-unlinked",
        path: context.path,
        message: "Canonical context exists but no instruction file links to it",
      });
    }
  }

  // Literal duplicates across instruction authorities (AGENTS.md and substantive CLAUDE.md).
  const authorities = files.filter(
    (file) => file.role === "authority" || file.role === "substantive-claude",
  );
  const occurrences = new Map<string, { file: InstructionFile; line: number }[]>();
  for (const file of authorities) {
    const seen = new Set<string>();
    for (const line of file.lines) {
      if (line.normalized.length < MIN_DUPLICATE_LENGTH || seen.has(line.normalized)) {
        continue;
      }
      seen.add(line.normalized);
      occurrences.set(line.normalized, [
        ...(occurrences.get(line.normalized) ?? []),
        { file, line: line.line },
      ]);
    }
  }
  // Aggregate per (file, related file) pair so large copies stay one reviewable item.
  const pairs = new Map<
    string,
    { code: string; file: string; other: string; lines: number[]; otherLine: number }
  >();
  const note = (code: string, file: string, line: number, other: string, otherLine: number) => {
    const key = `${code}\0${file}\0${other}`;
    const pair = pairs.get(key) ?? { code, file, other, lines: [], otherLine };
    pair.lines.push(line);
    pairs.set(key, pair);
  };
  for (const entries of occurrences.values()) {
    if (entries.length < 2) {
      continue;
    }
    for (const entry of entries) {
      const inherited = entries.find((other) => ancestorScope(other.file.scope, entry.file.scope));
      if (inherited) {
        note(
          "adoption-duplicate-inherited-instruction",
          entry.file.path,
          entry.line,
          inherited.file.path,
          inherited.line,
        );
        continue;
      }
      const sibling = entries.find(
        (other) =>
          other !== entry &&
          other.file.scope !== entry.file.scope &&
          !ancestorScope(entry.file.scope, other.file.scope),
      );
      if (sibling && entry.file.path < sibling.file.path) {
        note(
          "adoption-duplicate-sibling-instruction",
          entry.file.path,
          entry.line,
          sibling.file.path,
          sibling.line,
        );
      }
    }
  }
  for (const key of sortedUnique(pairs.keys())) {
    const pair = pairs.get(key)!;
    const first = Math.min(...pair.lines);
    const count = pair.lines.length === 1 ? "a line" : `${pair.lines.length} lines`;
    review.push({
      code: pair.code,
      path: `${pair.file}:${first}`,
      message:
        pair.code === "adoption-duplicate-inherited-instruction"
          ? `Repeats ${count} of inherited guidance from ${pair.other} (first at ${pair.other}:${pair.otherLine})`
          : `Shares ${count} with ${pair.other}; consider whether it belongs to a common parent scope`,
    });
  }
}

/** Substantive CLAUDE.md lines that do not already appear in the AGENTS.md chain for its scope. */
export function uniqueClaudeGuidance(
  file: InstructionFile,
  files: InstructionFile[],
): InstructionLine[] {
  const chain = new Set(
    files
      .filter(
        (other) =>
          other.name === "AGENTS.md" &&
          (other.scope === file.scope || ancestorScope(other.scope, file.scope)),
      )
      .flatMap((other) => other.lines.map((line) => line.normalized)),
  );
  return file.lines.filter((line) => !chain.has(line.normalized));
}

function scaffoldFor(boundary: Boundary): string {
  const manifestLines = boundary.manifests.map((manifest) => {
    const file = basename(manifest.path);
    const label = manifest.name ? `${manifest.kind} \`${manifest.name}\`` : manifest.kind;
    return `- ${label}: [\`${file}\`](${file})`;
  });
  const validation = boundary.validation.map((command) => `- \`${command.join(" ")}\``);
  return [
    `# ${boundary.manifests.find((manifest) => manifest.name)?.name ?? boundary.scope} agent guidance`,
    "",
    "Scope-local guidance for this boundary. Parent `AGENTS.md` files still apply; do not repeat them here.",
    "",
    "## Boundary",
    "",
    ...manifestLines,
    ...(validation.length ? ["", "## Validation", "", ...validation] : []),
    "",
  ].join("\n");
}

function rootScaffold(boundaries: Boundary[], canonicalContext: { path: string }[]): string | null {
  const root = boundaries.find((boundary) => boundary.scope === ".");
  const validation = (root?.validation ?? []).map((command) => `- \`${command.join(" ")}\``);
  const nested = boundaries
    .filter((boundary) => boundary.scope !== ".")
    .map((boundary) => `- [\`${boundary.scope}\`](${boundary.scope})`);
  const context = canonicalContext.map((entry) => `- [\`${entry.path}\`](${entry.path})`);
  if (!validation.length && !nested.length && !context.length) {
    return null;
  }
  return [
    "# Repository agent guidance",
    "",
    "Repository-wide invariants and ownership boundaries belong here; nested `AGENTS.md` files hold only local guidance.",
    ...(validation.length ? ["", "## Validation", "", ...validation] : []),
    ...(nested.length ? ["", "## Package boundaries", "", ...nested] : []),
    ...(context.length ? ["", "## Canonical context", "", ...context] : []),
    "",
  ].join("\n");
}

/**
 * Deterministic instruction edits split into approval groups:
 * - `instructions`: creates missing files only from established facts, and replaces a CLAUDE.md
 *   whose every substantive line already appears in its AGENTS.md chain with the adapter;
 * - `boundary-scaffolds`: new nested AGENTS.md (and adapters) for manifest-evidenced package or
 *   crate boundaries; a manifest proves a boundary exists, not that it needs local guidance;
 * - `claude-migration`: moves a substantive CLAUDE.md verbatim into an absent colocated
 *   AGENTS.md and leaves the adapter behind (pure relocation, same scope).
 */
export function instructionEdits(inventory: InstructionInventory): {
  instructions: InstructionEdit[];
  scaffolds: InstructionEdit[];
  migration: InstructionEdit[];
  review: Diagnostic[];
} {
  const instructions: InstructionEdit[] = [];
  const scaffolds: InstructionEdit[] = [];
  const migration: InstructionEdit[] = [];
  const review: Diagnostic[] = [];
  const files = new Map(inventory.files.map((file) => [file.path, file]));
  const scopes = new Set<string>([".", ...inventory.boundaries.map((boundary) => boundary.scope)]);
  for (const file of inventory.files) {
    scopes.add(file.scope);
  }

  for (const scope of sortedUnique(scopes)) {
    const agentsPath = scopePath(scope, "AGENTS.md");
    const claudePath = scopePath(scope, "CLAUDE.md");
    const agents = files.get(agentsPath);
    const claude = files.get(claudePath);
    if (inventory.unsafePaths.includes(agentsPath) || inventory.unsafePaths.includes(claudePath)) {
      continue;
    }
    const boundary = inventory.boundaries.find((candidate) => candidate.scope === scope);
    let agentsWillExist = Boolean(agents);
    let target = instructions;

    if (claude?.role === "substantive-claude") {
      if (!editable(claude)) {
        continue;
      }
      const unique = uniqueClaudeGuidance(claude, inventory.files);
      if (agents && unique.length === 0) {
        instructions.push({
          path: claudePath,
          beforeSha256: claude.sha256,
          after: ADAPTER,
          reason:
            "Every substantive CLAUDE.md line already appears in the applicable AGENTS.md chain",
          provenance: [{ path: claudePath, sha256: claude.sha256 }],
        });
      } else if (!agents) {
        const imports = claude.content.split("\n").some((line) => /^@\S+$/.test(line.trim()));
        if (imports) {
          review.push({
            code: "adoption-claude-review",
            path: claudePath,
            message:
              "Substantive CLAUDE.md uses @ imports, which AGENTS.md readers do not expand; migrate it explicitly",
          });
        } else {
          migration.push(
            {
              path: agentsPath,
              beforeSha256: null,
              after: claude.content,
              reason:
                "Relocate substantive CLAUDE.md guidance verbatim into the scope's AGENTS.md authority",
              provenance: [{ path: claudePath, sha256: claude.sha256 }],
            },
            {
              path: claudePath,
              beforeSha256: claude.sha256,
              after: ADAPTER,
              reason: "Leave the import-only adapter after relocating its guidance",
              provenance: [{ path: claudePath, sha256: claude.sha256 }],
            },
          );
        }
      } else {
        review.push({
          code: "adoption-claude-review",
          path: claudePath,
          message: `CLAUDE.md has ${unique.length} line(s) not present in its AGENTS.md chain (first at line ${unique[0]!.line}); migrate them into ${agentsPath} or provide a proposal`,
        });
      }
      continue;
    }
    if (claude?.role === "import-mismatch") {
      continue;
    }

    if (!agents) {
      let content: string | null;
      let provenanceBoundaries: Boundary[];
      if (scope === ".") {
        content = rootScaffold(inventory.boundaries, inventory.canonicalContext);
        provenanceBoundaries = inventory.boundaries;
      } else if (boundary) {
        content = scaffoldFor(boundary);
        provenanceBoundaries = [boundary];
      } else {
        content = null;
        provenanceBoundaries = [];
      }
      if (content !== null) {
        if (scope !== ".") {
          target = scaffolds;
        }
        target.push({
          path: agentsPath,
          beforeSha256: null,
          after: content,
          reason:
            scope === "."
              ? "Root scaffold from discovered validation commands, package boundaries and canonical context"
              : "Package or crate boundary evidenced by its manifest",
          provenance: provenanceBoundaries
            .flatMap((item) => item.manifests)
            .map((manifest) => ({ path: manifest.path, sha256: manifest.sha256 })),
        });
        agentsWillExist = true;
      } else if (scope !== "." && !boundary && claude) {
        review.push({
          code: "adoption-agents-review",
          path: agentsPath,
          message:
            "CLAUDE.md adapter has no AGENTS.md and no manifest supplies guidance; author this scope",
        });
      }
    }
    if (!claude && agentsWillExist && (!agents || editable(agents))) {
      target.push({
        path: claudePath,
        beforeSha256: null,
        after: ADAPTER,
        reason: "Colocated import-only Claude adapter for the scope's AGENTS.md (REPO-022)",
      });
    }
  }
  return {
    instructions: byPath(instructions),
    scaffolds: byPath(scaffolds),
    migration: byPath(migration),
    review,
  };
}

export type InstructionProposal = {
  schemaVersion: 1;
  rationale: string;
  edits: InstructionEdit[];
  retired?: { path: string; text: string; reason: string }[];
};

/**
 * Validate an agent- or owner-authored relocation/condensation proposal. Every substantive line
 * removed from an edited file must reappear in the same or a broader scope, or be explicitly
 * retired with a reason. Moving guidance into a narrower scope is refused (REPO-002 / REPO-022).
 */
export function validateProposal(
  root: string,
  value: unknown,
  inventory: InstructionInventory,
): {
  edits: InstructionEdit[];
  diagnostics: Diagnostic[];
  retired: NonNullable<InstructionProposal["retired"]>;
} {
  const diagnostics: Diagnostic[] = [];
  const fail = (message: string, path?: string) =>
    diagnostics.push({ code: "adoption-proposal-invalid", message, ...(path ? { path } : {}) });
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.rationale !== "string" ||
    !value.rationale.trim() ||
    !Array.isArray(value.edits) ||
    value.edits.length === 0
  ) {
    fail("Proposal must declare schemaVersion 1, a rationale and at least one edit");
    return { edits: [], diagnostics, retired: [] };
  }
  const files = new Map(inventory.files.map((file) => [file.path, file]));
  const edits: InstructionEdit[] = [];
  for (const raw of value.edits) {
    if (
      !isRecord(raw) ||
      typeof raw.path !== "string" ||
      (raw.beforeSha256 !== null && typeof raw.beforeSha256 !== "string") ||
      typeof raw.after !== "string" ||
      typeof raw.reason !== "string" ||
      !Array.isArray(raw.provenance) ||
      raw.provenance.length === 0 ||
      !raw.provenance.every((entry) => isRecord(entry) && typeof entry.path === "string")
    ) {
      fail("Each edit needs path, beforeSha256, after, reason and non-empty provenance");
      continue;
    }
    const path = posix.normalize(raw.path);
    const name = posix.basename(path);
    if (
      path !== raw.path ||
      path.startsWith("../") ||
      posix.isAbsolute(path) ||
      (name !== "AGENTS.md" && name !== "CLAUDE.md") ||
      !safeScope(root, dirname(join(root, path)))
    ) {
      fail("Proposals may only edit AGENTS.md or CLAUDE.md inside the repository", raw.path);
      continue;
    }
    const current = regularFile(join(root, path));
    if (current === "unsafe" || (current === null ? null : digest(current)) !== raw.beforeSha256) {
      fail("beforeSha256 does not match the current file", path);
      continue;
    }
    const existing = files.get(path);
    if (existing && (existing.dirty || existing.tracked === false)) {
      fail("Proposal edits a dirty or untracked instruction file", path);
      continue;
    }
    if (edits.some((edit) => edit.path === path)) {
      fail("Proposal edits the same file twice", path);
      continue;
    }
    const provenance = (raw.provenance as { path: string }[]).map((entry) => {
      const source = regularFile(join(root, entry.path));
      if (source === null || source === "unsafe") {
        fail("Provenance source is missing or unsafe", entry.path);
      }
      return {
        path: entry.path,
        sha256: typeof source === "string" ? digest(source) : null,
      };
    });
    edits.push({
      path,
      beforeSha256: raw.beforeSha256,
      after: raw.after,
      reason: raw.reason,
      provenance,
    });
  }
  const retired: NonNullable<InstructionProposal["retired"]> = [];
  for (const entry of Array.isArray(value.retired) ? value.retired : []) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.text !== "string" ||
      typeof entry.reason !== "string" ||
      !entry.reason.trim()
    ) {
      fail("Retired guidance needs path, text and a reason");
    } else {
      retired.push({ path: entry.path, text: entry.text, reason: entry.reason });
    }
  }
  if (diagnostics.length) {
    return { edits: [], diagnostics, retired };
  }

  // Guidance preservation: where does each removed line land after the proposal?
  const after = new Map(inventory.files.map((file) => [file.path, file.lines]));
  for (const edit of edits) {
    after.set(edit.path, substantiveLines(edit.after));
  }
  const landing = new Map<string, Set<string>>();
  for (const [path, lines] of after) {
    for (const line of lines) {
      landing.set(line.normalized, (landing.get(line.normalized) ?? new Set()).add(scopeOf(path)));
    }
  }
  const retiredKeys = new Set(
    retired.map((entry) => `${entry.path}\0${normalizeLine(entry.text)}`),
  );
  for (const edit of edits) {
    const before = files.get(edit.path);
    if (!before) {
      continue;
    }
    const kept = new Set(substantiveLines(edit.after).map((line) => line.normalized));
    for (const line of before.lines) {
      if (kept.has(line.normalized)) {
        continue;
      }
      if (retiredKeys.has(`${edit.path}\0${line.normalized}`)) {
        continue;
      }
      const scopes = [...(landing.get(line.normalized) ?? [])];
      if (scopes.some((scope) => scope === before.scope || ancestorScope(scope, before.scope))) {
        continue;
      }
      diagnostics.push(
        scopes.length
          ? {
              code: "adoption-proposal-narrows-scope",
              path: `${edit.path}:${line.line}`,
              message: `Guidance would only remain in narrower scope(s) ${sortedUnique(scopes).join(", ")}; keep it at ${before.scope} or retire it explicitly`,
            }
          : {
              code: "adoption-proposal-drops-guidance",
              path: `${edit.path}:${line.line}`,
              message:
                "Removed guidance does not reappear anywhere; relocate it or list it under retired with a reason",
            },
      );
    }
  }
  return {
    edits: byPath(edits),
    diagnostics,
    retired,
  };
}

/** Content hashes that instruction edits were derived from; bound into every approval. */
export function instructionEvidence(inventory: InstructionInventory) {
  return {
    files: inventory.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
    manifests: inventory.boundaries.flatMap((boundary) =>
      boundary.manifests.map((manifest) => ({ path: manifest.path, sha256: manifest.sha256 })),
    ),
    unsafePaths: inventory.unsafePaths,
  };
}
