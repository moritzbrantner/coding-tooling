import { lstatSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  ancestorScope,
  digest,
  instructionEdits,
  instructionEvidence,
  inventoryInstructions,
  regularFile,
  safeScope,
  scopeOf,
  sortedUnique,
  conventionLineIndex,
  validateProposal,
  type InstructionEdit,
  type InstructionInventory,
} from "./adoption-instructions.ts";
import { planToolchain } from "./adoption-toolchain.ts";
import { repositoryFoundationRecommendation } from "./bootstrap.ts";
import {
  installedEnforcementRuleIds,
  previewConventionEnforcement,
  type EnforcementPreview,
} from "./convention-enforcement.ts";
import { prepareConventionAdoption } from "./convention-registry.ts";
import { resolveConventions } from "./conventions.ts";
import { declaredComponents, loadConfig, runPlan } from "./core.ts";
import { foundationAudit } from "./foundation-audit.ts";
import type {
  Component,
  Diagnostic,
  ResultEnvelope,
  ResultStatus,
  ToolingConfig,
} from "./model.ts";
import { normalizeRepository } from "./normalization.ts";
import {
  readJson,
  relativePosix,
  repositoryRoot,
  runCommand,
  walkFiles,
  type CommandResult,
} from "./shared.ts";
import { inspectTaskContext } from "./task-inspection.ts";
import { containedTaskPath } from "./task-scope-selection.ts";

export const ADOPTION_PLAN_VERSION = "coding-tooling/adoption-plan/v1" as const;

export type AdoptionOptions = {
  root?: string;
  conventionsRoot?: string;
  registryPath?: string;
  group?: string;
  approval?: string;
  /** Explicit task targets whose instruction chain is resolved in addition to representative tasks. */
  targets?: string[];
  /** Agent- or owner-authored instruction relocation proposal (JSON). */
  proposalPath?: string;
  /** Run the repository's ordinary `fast` tier after apply (default true). */
  validate?: boolean;
  /** Run `coding-tooling normalize` (formatter and lint autofixes) after applying, before validation. */
  normalize?: boolean;
  /** Runs toolchain install commands; injectable so tests do not install from the network. */
  install?: (command: string[], cwd: string) => CommandResult;
  /** Validation tier used after apply. */
  tier?: string;
  /** Run newly enforced oxlint/builtin rules read-only to preview violations (default true). */
  previewEnforcement?: boolean;
};

type Group = {
  preview: { id: string } & Record<string, unknown>;
  apply: () => Record<string, unknown>;
  /** Enforcement entries of a planned convention snapshot (not bound into the approval). */
  enforcement?: unknown[];
};

export type AdoptionState = {
  data: Record<string, unknown>;
  review: Diagnostic[];
  groups: Group[];
  plans: ({ id: string; approval: string } & Record<string, unknown>)[];
};

const CONVENTION_FILES = ["conventions.json", "conventions.lock.json"];

function markdownFiles(base: string, directory: string, include: (path: string) => boolean) {
  return sortedUnique(
    walkFiles(join(base, directory), 20)
      .filter((path) => path.endsWith(".md"))
      .map((path) => relativePosix(base, path))
      .filter(include),
  ).flatMap((path) => {
    const content = regularFile(join(base, path));
    return typeof content === "string" ? [{ path, content }] : [];
  });
}

function conventionTexts(root: string, sourceRoot: string | undefined) {
  const cached = markdownFiles(root, ".conventions", (path) => path !== ".conventions/index.md");
  if (cached.length || !sourceRoot) {
    return cached;
  }
  return ["principles", "conventions", "technologies"].flatMap((directory) =>
    markdownFiles(sourceRoot, directory, () => true),
  );
}

function toolchainGroup(
  root: string,
  plan: ReturnType<typeof planToolchain>,
  install: (command: string[], cwd: string) => CommandResult = (command, cwd) =>
    runCommand(command[0]!, command.slice(1), cwd),
): Group {
  const edits = plan.edits;
  return {
    preview: {
      id: "toolchain",
      kind: "toolchain",
      tools: plan.tools,
      install: plan.installs,
      edits,
    },
    apply: () => {
      const files = instructionGroup(root, "toolchain", edits).apply().files;
      const installs = plan.installs.map((step) => {
        const result = install(step.command, step.path === "." ? root : join(root, step.path));
        if (result.status !== 0 || result.error) {
          throw new Error(
            `${step.command.join(" ")} failed in ${step.path} (package.json is already updated; rerun it): ${(result.error ?? result.stderr).trim().split("\n").slice(-3).join(" ")}`,
          );
        }
        return { path: step.path, command: step.command, status: "passed" };
      });
      return { files, install: installs };
    },
  };
}

function instructionGroup(
  root: string,
  id: string,
  edits: InstructionEdit[],
  extra: Record<string, unknown> = {},
): Group {
  return {
    preview: { id, kind: "instructions", ...extra, edits },
    apply: () => {
      for (const edit of edits) {
        const path = join(root, edit.path);
        const current = regularFile(path);
        if (
          !safeScope(root, dirname(path)) ||
          current === "unsafe" ||
          (current === null ? null : digest(current)) !== edit.beforeSha256
        ) {
          throw new Error(`Instruction destination changed after planning: ${edit.path}`);
        }
      }
      const diff = edits.map((edit) => {
        const path = join(root, edit.path);
        const before = regularFile(path);
        if (edit.beforeSha256 === null) {
          writeFileSync(path, edit.after, { encoding: "utf8", flag: "wx" });
        } else {
          // Replace atomically within the same directory; never write through a link.
          const temporary = join(dirname(path), `.${Date.now()}.adoption.tmp`);
          writeFileSync(temporary, edit.after, { encoding: "utf8", flag: "wx" });
          renameSync(temporary, path);
        }
        return {
          path: edit.path,
          beforeSha256: edit.beforeSha256,
          afterSha256: digest(edit.after),
          diff: unifiedDiff(edit.path, typeof before === "string" ? before : null, edit.after),
        };
      });
      return { files: diff };
    },
  };
}

/** Minimal unified diff (whole-file hunk) for small instruction files. */
export function unifiedDiff(path: string, before: string | null, after: string): string {
  const left = before === null ? [] : before.replace(/\n$/, "").split("\n");
  const right = after.replace(/\n$/, "").split("\n");
  const table: number[][] = Array.from({ length: left.length + 1 }, () =>
    Array.from({ length: right.length + 1 }, () => 0),
  );
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      table[i]![j] =
        left[i] === right[j]
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      lines.push(` ${left[i++]}`);
      j++;
    } else if (j < right.length && (i >= left.length || table[i]![j + 1]! > table[i + 1]![j]!)) {
      lines.push(`+${right[j++]}`);
    } else {
      lines.push(`-${left[i++]}`);
    }
  }
  return [
    `--- ${before === null ? "/dev/null" : `a/${path}`}`,
    `+++ b/${path}`,
    `@@ -${left.length ? 1 : 0},${left.length} +1,${right.length} @@`,
    ...lines,
    "",
  ].join("\n");
}

/** Each chain runs a full task-context inspection; very large monorepos would take minutes. */
const MAX_BOUNDARY_CHAINS = 50;

function chainScopes(inventory: InstructionInventory, review: Diagnostic[]): string[] {
  const nested = inventory.boundaries
    .map((boundary) => boundary.scope)
    .filter((scope) => scope !== ".");
  if (nested.length <= MAX_BOUNDARY_CHAINS) {
    return nested;
  }
  const instructionScopes = inventory.files
    .map((file) => file.scope)
    .filter((scope) => scope !== ".");
  const related = nested.filter((scope) =>
    instructionScopes.some(
      (instruction) =>
        instruction === scope ||
        ancestorScope(instruction, scope) ||
        ancestorScope(scope, instruction),
    ),
  );
  const selected = related.slice(0, MAX_BOUNDARY_CHAINS);
  review.push({
    code: "adoption-discovery-bounded",
    message: `${nested.length} nested boundaries exceed the chain bound of ${MAX_BOUNDARY_CHAINS}; resolved chains only for ${selected.length} boundaries related to nested instruction files (use --target for others)`,
  });
  return selected;
}

function instructionChains(
  root: string,
  inventory: InstructionInventory,
  policy: ResultEnvelope<Record<string, unknown>>,
  targets: string[],
  review: Diagnostic[],
) {
  const nested = chainScopes(inventory, review);
  const tasks: { id: string; targets: string[] }[] = [
    { id: "repository", targets: ["."] },
    ...nested.map((scope) => ({ id: `boundary:${scope}`, targets: [scope] })),
    ...(nested.length > 1 ? [{ id: "cross-boundary", targets: nested }] : []),
    ...(targets.length ? [{ id: "requested", targets: sortedUnique(targets) }] : []),
  ];
  return tasks.map((task) => {
    const result = inspectTaskContext(root, { targets: task.targets, policyContext: policy });
    const context = result.data.taskContext as
      | { boundaries?: { instructions?: unknown }; selection?: { conservative?: unknown } }
      | undefined;
    const discovered = Array.isArray(context?.boundaries?.instructions)
      ? (context.boundaries.instructions as string[])
      : [];
    const targetScopes = task.targets.map((target) => {
      const entry = lstatSync(join(root, target), { throwIfNoEntry: false });
      return entry?.isDirectory() ? target : scopeOf(target);
    });
    // Task inspection widens to every instruction file when no knowledge scope is declared;
    // the chain itself is the root-to-target ancestors plus files inside directory targets.
    const applies = (path: string) => {
      const scope = scopeOf(path);
      return targetScopes.some(
        (target) =>
          scope === target ||
          ancestorScope(scope, target) ||
          (task.id !== "repository" && ancestorScope(target, scope)),
      );
    };
    const inRepository = discovered.filter((path) => !path.startsWith("../"));
    return {
      id: task.id,
      targets: task.targets,
      status: result.status === "error" ? "unavailable" : "resolved",
      instructions: inRepository.filter(applies),
      outsideRepository: discovered.filter((path) => path.startsWith("../")),
      conservativeSelection: context?.selection?.conservative === true,
    };
  });
}

function exceptionStatus(
  root: string,
  config: ToolingConfig,
  ruleSources: Record<string, unknown> | undefined,
  review: Diagnostic[],
) {
  return (config.taskKnowledge?.exceptions ?? []).map((exception) => {
    const sourceAvailable = containedTaskPath(root, exception.source);
    const ruleKnown = ruleSources ? exception.ruleId in ruleSources : null;
    if (!sourceAvailable || ruleKnown === false) {
      review.push({
        code: "adoption-exception-unresolved",
        path: exception.source,
        message: `Local exception for ${exception.ruleId} ${!sourceAvailable ? "cites a missing source" : "names a rule the selected conventions do not define"}; it is preserved unchanged`,
      });
    }
    return { ...exception, sourceAvailable, ruleKnown, preserved: true };
  });
}

/** Compute the full read-only adoption state shared by plan, apply and portfolio. */
function moduleRecommendation(
  module: string,
  detected: ReadonlySet<string>,
  recommendedModules: readonly string[],
): "technology" | "discretionary" | null {
  if (detected.has(module)) {
    return "technology";
  }
  return recommendedModules.includes(module) ? "discretionary" : null;
}

export function adoptionState(root: string, options: AdoptionOptions = {}): AdoptionState {
  const review: Diagnostic[] = [];
  let config: ToolingConfig = { schemaVersion: 1 };
  let components: Component[] = [];
  try {
    config = loadConfig(root);
    components = declaredComponents(root, config);
  } catch (error) {
    review.push({
      code: "adoption-config-invalid",
      path: ".coding-tooling.json",
      message: error instanceof Error ? error.message : String(error),
    });
  }
  const policy = resolveConventions({
    root,
    conventionsRoot: options.conventionsRoot,
    registryPath: options.registryPath,
  });
  const sourceRoot =
    typeof policy.data.sourceRoot === "string" ? policy.data.sourceRoot : undefined;
  const ruleSources =
    policy.status === "passed" && typeof policy.data.ruleSources === "object"
      ? (policy.data.ruleSources as Record<string, unknown>)
      : undefined;

  const inventory = inventoryInstructions(
    root,
    components,
    conventionLineIndex(conventionTexts(root, sourceRoot)),
  );
  review.push(...inventory.review);
  const edits = instructionEdits(inventory);
  review.push(...edits.review);
  const groups: Group[] = [];
  const evidence = instructionEvidence(inventory);
  if (edits.instructions.length) {
    groups.push(instructionGroup(root, "instructions", edits.instructions, { evidence }));
  }
  if (edits.scaffolds.length) {
    groups.push(instructionGroup(root, "boundary-scaffolds", edits.scaffolds, { evidence }));
  }
  if (edits.migration.length) {
    groups.push(instructionGroup(root, "claude-migration", edits.migration, { evidence }));
  }

  if (options.proposalPath) {
    const proposal = readJson<unknown>(resolve(options.proposalPath));
    const validated = validateProposal(root, proposal, inventory);
    review.push(...validated.diagnostics);
    if (proposal === undefined) {
      review.push({
        code: "adoption-proposal-invalid",
        message: "Proposal file is not readable JSON",
      });
    } else if (!validated.diagnostics.length) {
      groups.push(
        instructionGroup(root, "proposal", validated.edits, {
          rationale: (proposal as { rationale: string }).rationale,
          retired: validated.retired,
          evidence,
        }),
      );
    }
  }

  // Convention modules: recommendation vs approved selection vs installed vs enforced.
  let conventions: Record<string, unknown>;
  const dirtyConventionFiles = inventory.git.dirty.filter(
    (path) => CONVENTION_FILES.includes(path) || path.startsWith(".conventions/"),
  );
  try {
    if (inventory.unsafeManifest) {
      throw new Error("Unsafe package boundary prevents convention recommendations");
    }
    if (dirtyConventionFiles.length) {
      throw new Error(
        `Convention selection or cache has uncommitted changes: ${dirtyConventionFiles.join(", ")}`,
      );
    }
    const recommendation = repositoryFoundationRecommendation(root);
    const detected = new Set(recommendation.technologies);
    const technology = recommendation.modules.filter((module) => detected.has(module));
    const discretionary = recommendation.modules.filter((module) => !detected.has(module));
    const registry = prepareConventionAdoption(
      [
        { id: "technology-conventions", modules: technology },
        { id: "review-conventions", modules: discretionary },
      ],
      { root, conventionsRoot: options.conventionsRoot, registryPath: options.registryPath },
    );
    const moduleEvidence = (module: string) =>
      recommendation.components
        .filter((component) => component.technologies.includes(module))
        .map((component) => ({
          component: component.name,
          path: component.path,
          kind: component.kind,
        }));
    const modules = sortedUnique([
      ...recommendation.modules,
      ...registry.selected,
      ...registry.installed,
    ]);
    conventions = {
      status: "available",
      technologies: recommendation.technologies,
      selectedModules: registry.selected,
      installedModules: registry.installed,
      resolvedModules: registry.resolved,
      technologyCandidates: technology,
      reviewCandidates: discretionary,
      stale: registry.groups.some((group) => group.preview.id === "refresh-conventions"),
      authority: registry.authority,
      modules: modules.map((module) => ({
        module,
        recommendation: moduleRecommendation(module, detected, recommendation.modules),
        evidence: moduleEvidence(module),
        selected: registry.selected.includes(module),
        installed: registry.installed.includes(module),
      })),
    };
    groups.push(...registry.groups);
    const { authority } = registry;
    if (authority.status === "behind" || authority.status === "diverged") {
      review.push({
        code: "adoption-authority-behind",
        path: authority.root,
        message: `Convention authority checkout is ${authority.behind} commit(s) behind ${authority.upstream}${authority.status === "diverged" ? ` and ${authority.ahead} ahead` : ""} (last fetched state); update it before applying convention groups (REPO-018)`,
      });
    } else if (authority.status === "dirty") {
      review.push({
        code: "adoption-authority-dirty",
        path: authority.root,
        message:
          "Convention authority checkout has uncommitted changes; convention groups would install an unpublished snapshot",
      });
    }
  } catch (error) {
    conventions = {
      status: "blocked",
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  // Convention tools must be declared where CI installs them, before rules that need them apply.
  const toolchain = planToolchain(
    root,
    components,
    groups.flatMap((group) => group.enforcement ?? []),
  );
  review.push(...toolchain.review);
  if (toolchain.edits.length || toolchain.installs.length) {
    const first = groups.findIndex((group) => group.enforcement !== undefined);
    groups.splice(
      first < 0 ? groups.length : first,
      0,
      toolchainGroup(root, toolchain, options.install),
    );
  }

  const foundation = foundationAudit(root);
  const foundationComponents =
    (foundation.data.components as Record<string, { status: string; diagnostics: Diagnostic[] }>) ??
    {};
  const prerequisites = Object.fromEntries(
    Object.entries(foundationComponents).map(([name, component]) => [
      name,
      {
        status: component.status,
        diagnostics: component.diagnostics.map(
          (diagnostic) => diagnostic.code ?? diagnostic.message,
        ),
      },
    ]),
  );

  // Newly enforced rules per convention group: tool prerequisites and current violations.
  const installedRules = new Set(installedEnforcementRuleIds(root));
  const previews = new Map<Group, EnforcementPreview[]>();
  for (const group of groups) {
    if (!group.enforcement) {
      continue;
    }
    const added = group.enforcement.filter(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        !installedRules.has(String((value as { ruleId?: unknown }).ruleId)),
    );
    const preview = previewConventionEnforcement(root, components, added, {
      run: options.previewEnforcement !== false,
    });
    previews.set(group, preview);
    for (const rule of preview) {
      if (rule.missingTools.length) {
        review.push({
          code: "adoption-enforcement-prerequisite-missing",
          path: group.preview.id,
          message: `${rule.ruleId} needs ${rule.missingTools.join(", ")}, which is not installed; apply the toolchain group (or install it) before applying ${group.preview.id}`,
        });
      }
      if (rule.status === "failed") {
        review.push({
          code: "adoption-enforcement-would-fail",
          path: group.preview.id,
          message: `Applying ${group.preview.id} enforces ${rule.ruleId}, which currently reports ${rule.violations} violation(s)`,
        });
      }
    }
  }

  const plans = groups.map((group) => ({
    ...group.preview,
    ...(previews.has(group) ? { newEnforcement: previews.get(group) } : {}),
    approval: digest(JSON.stringify({ root, preview: group.preview })),
  }));
  const data = {
    planVersion: ADOPTION_PLAN_VERSION,
    conventions,
    enforcement: foundationComponents.conventions?.status ?? "unknown",
    prerequisites,
    policy: {
      status: policy.status,
      sourceRoot: sourceRoot ?? null,
      sourceRevision: policy.data.sourceRevision ?? null,
    },
    exceptions: exceptionStatus(root, config, ruleSources, review),
    instructions: {
      files: inventory.files.map(({ content: _content, lines, ...file }) => ({
        ...file,
        substantiveLines: lines.length,
      })),
      boundaries: inventory.boundaries,
      canonicalContext: inventory.canonicalContext,
      chains: instructionChains(root, inventory, policy, options.targets ?? [], review),
    },
    worktree: inventory.git,
    groups: plans,
    limitations: [
      "Findings are literal and structural; they do not prove semantic contradiction, intent or convention compliance.",
      "Recommended modules are candidates; only an applied group changes the approved selection.",
      "Relocation and condensation of existing prose require an explicit proposal and owner approval.",
    ],
  };
  return { data, review, groups, plans };
}

export function adoptionCommand(
  action: "plan" | "apply",
  options: AdoptionOptions = {},
): ResultEnvelope<Record<string, unknown>> {
  const started = Date.now();
  const root = resolve(options.root ?? repositoryRoot());
  function result(
    status: ResultStatus,
    data: Record<string, unknown>,
    diagnostics: Diagnostic[] = [],
  ): ResultEnvelope<Record<string, unknown>> {
    return {
      schemaVersion: 1,
      operation: "adoption",
      status,
      durationMs: Date.now() - started,
      data: { root, ...data },
      diagnostics,
    };
  }
  try {
    if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) {
      throw new Error("Select a real repository directory, not a symlink");
    }
    const state = adoptionState(root, options);
    if (action === "plan") {
      return result("passed", state.data, state.review);
    }
    const index = state.plans.findIndex((plan) => plan.id === options.group);
    const plan = state.plans[index];
    const group = state.groups[index];
    if (!plan || !group || plan.approval !== options.approval) {
      return result("failed", state.data, [
        {
          code: "adoption-approval-stale",
          message:
            "Select a current migration group and its exact approval hash from adoption plan",
        },
      ]);
    }
    const applied = group.apply();
    const after = adoptionState(root, {
      ...options,
      proposalPath: undefined,
      previewEnforcement: false,
    });
    const afterConventions = after.data.conventions as { status: string; reason?: string };
    const conventionsBlocked = afterConventions.status === "blocked";
    let normalization: Record<string, unknown> | undefined;
    if (options.normalize) {
      const normalized = normalizeRepository(root);
      const passes = Array.isArray(normalized.data.passes)
        ? (normalized.data.passes as { results: { id: string; status: string }[] }[])
        : [];
      const appliedNormalizers = (passes[0]?.results ?? []).map(
        (item) => `${item.id} ${item.status}`,
      );
      normalization = {
        status: normalized.status,
        result: normalized.data.result,
        changed: normalized.data.changed,
        normalizers: appliedNormalizers,
        diagnostics: normalized.diagnostics,
      };
    }
    let validation: Record<string, unknown> = { status: "not-run" };
    let failedCapabilities: string[] = [];
    let status: ResultStatus = "passed";
    if (options.validate !== false) {
      const tier = options.tier ?? "fast";
      const run = runPlan({ root, tier });
      const results = Array.isArray(run.data.results)
        ? (run.data.results as { capability?: string; component?: string; status?: string }[])
        : [];
      validation = {
        status: run.status,
        tier,
        failedChecks: results
          .filter((check) => check.status !== "passed")
          .map(
            (check) =>
              `${check.component ?? "repository"}:${check.capability ?? "unknown"} ${check.status}`,
          ),
        diagnostics: run.diagnostics,
      };
      failedCapabilities = results
        .filter((check) => check.status !== "passed")
        .map((check) => check.capability ?? "unknown");
      status = run.status === "error" ? "unavailable" : run.status;
    }
    return result(
      status,
      {
        group: plan.id,
        applied,
        ...(normalization ? { normalization } : {}),
        validation,
        remainingGroups: after.plans.map((remaining) => remaining.id),
        ...(conventionsBlocked
          ? { blockedGroups: { conventions: afterConventions.reason ?? "blocked" } }
          : {}),
        followUp: [
          ...(!options.normalize &&
          failedCapabilities.some(
            (capability) => capability === "lint" || capability === "format:check",
          )
            ? [
                "coding-tooling normalize (apply formatter and lint autofixes for the new conventions)",
              ]
            : []),
          "git diff",
          ...(conventionsBlocked
            ? ["git commit (convention groups are re-planned only from committed selection files)"]
            : []),
          `coding-tooling adoption plan --root ${root}`,
          ...(options.validate === false
            ? [`coding-tooling run --tier ${options.tier ?? "fast"}`]
            : []),
        ],
      },
      after.review,
    );
  } catch (error) {
    return result("error", {}, [
      {
        code: "adoption-error",
        message: error instanceof Error ? error.message : String(error),
      },
    ]);
  }
}
