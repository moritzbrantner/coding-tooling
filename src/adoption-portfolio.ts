import { lstatSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import { adoptionState } from "./adoption.ts";
import { sortedUnique } from "./adoption-instructions.ts";
import { repositoryDirectories } from "./fleet-authority-graph.ts";
import type { Diagnostic, ResultEnvelope } from "./model.ts";

export const ADOPTION_PORTFOLIO_VERSION = "coding-tooling/adoption-portfolio/v1" as const;

const INSTRUCTION_GAPS = new Set([
  "adoption-root-agents-missing",
  "adoption-agents-review",
  "adoption-instruction-reference-broken",
  "adoption-instruction-reference-outside",
  "adoption-claude-import-mismatch",
  "adoption-canonical-context-unlinked",
]);

/** Categories a repository can fall into; a repository may appear in several. */
export type PortfolioCategory =
  | "not-installed"
  | "stale"
  | "missing-prerequisites"
  | "instruction-gaps"
  | "manual-review";

function countByCode(items: Diagnostic[]): Record<string, number> {
  return Object.fromEntries(
    sortedUnique(items.map((item) => item.code ?? "unknown")).map((code) => [
      code,
      items.filter((item) => (item.code ?? "unknown") === code).length,
    ]),
  );
}

function classify(state: ReturnType<typeof adoptionState>) {
  const conventions = state.data.conventions as {
    status: string;
    selectedModules?: string[];
    stale?: boolean;
    reason?: string;
  };
  const prerequisites = state.data.prerequisites as Record<string, { status: string }>;
  const groups = state.plans.map((plan) => plan.id);
  const missingPrerequisites = Object.entries(prerequisites)
    .filter(([, component]) => component.status !== "adopted")
    .map(([name, component]) => `${name}:${component.status}`);
  const instructionGaps = state.review.filter((item) => INSTRUCTION_GAPS.has(item.code ?? ""));
  const manualReview = state.review.filter((item) => !INSTRUCTION_GAPS.has(item.code ?? ""));
  const categories: PortfolioCategory[] = [];
  if (conventions.status === "available" && !conventions.selectedModules?.length) {
    categories.push("not-installed");
  }
  if (conventions.stale) {
    categories.push("stale");
  }
  if (missingPrerequisites.length) {
    categories.push("missing-prerequisites");
  }
  if (
    instructionGaps.length ||
    groups.some((id) => id === "instructions" || id === "boundary-scaffolds")
  ) {
    categories.push("instruction-gaps");
  }
  if (manualReview.length || conventions.status === "blocked") {
    categories.push("manual-review");
  }
  return {
    categories,
    conventions: {
      status: conventions.status,
      selectedModules: conventions.selectedModules ?? [],
      stale: conventions.stale ?? false,
      ...(conventions.reason ? { reason: conventions.reason } : {}),
    },
    missingPrerequisites,
    instructionGaps: countByCode(instructionGaps),
    manualReview: countByCode(manualReview),
    availableGroups: groups,
  };
}

/**
 * Read-only portfolio overview across explicitly selected repositories. It never applies a group:
 * adoption changes stay owned, approved and validated per repository.
 */
export function adoptionPortfolio(options: {
  fleetRoot?: string;
  repositories?: string[];
  conventionsRoot?: string;
  registryPath?: string;
}): ResultEnvelope<Record<string, unknown>> {
  const started = Date.now();
  const diagnostics: Diagnostic[] = [];
  const roots = sortedUnique([
    ...(options.fleetRoot ? repositoryDirectories(resolve(options.fleetRoot)) : []),
    ...(options.repositories ?? []).map((path) => resolve(path)),
  ]);
  const repositories = roots.flatMap((root) => {
    try {
      if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) {
        throw new Error("Select a real repository directory, not a symlink");
      }
      const state = adoptionState(root, {
        conventionsRoot: options.conventionsRoot,
        registryPath: options.registryPath,
        previewEnforcement: false,
      });
      return [{ repository: basename(root), root, ...classify(state) }];
    } catch (error) {
      diagnostics.push({
        code: "adoption-portfolio-repository-unavailable",
        path: root,
        message: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  });
  const categories: PortfolioCategory[] = [
    "not-installed",
    "stale",
    "missing-prerequisites",
    "instruction-gaps",
    "manual-review",
  ];
  return {
    schemaVersion: 1,
    operation: "adoption",
    status: roots.length === 0 ? "unavailable" : diagnostics.length ? "unavailable" : "passed",
    durationMs: Date.now() - started,
    data: {
      portfolioVersion: ADOPTION_PORTFOLIO_VERSION,
      repositories,
      summary: Object.fromEntries(
        categories.map((category) => [
          category,
          repositories
            .filter((repository) => repository.categories.includes(category))
            .map((repository) => repository.repository),
        ]),
      ),
      limitations: [
        "Read-only: no repository is changed, committed or migrated by the portfolio report.",
        "Categories summarize structural evidence; they are not compliance or quality scores.",
      ],
    },
    diagnostics: roots.length
      ? diagnostics
      : [
          {
            code: "adoption-portfolio-empty",
            message: "Select repositories with --fleet-root <dir> or --repo <path>",
          },
        ],
  };
}
