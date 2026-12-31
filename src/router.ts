#!/usr/bin/env bun

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { agentSummaryCommand } from "./agent-summary.ts";
import { agentHandoffCommand, agentVerificationCommand, taskPacketCommand } from "./agent-work.ts";
import { ciDurations, formatCiDurations } from "./ci-durations.ts";
import { formatCiReliability } from "./ci-reliability-format.ts";
import { ciReliability } from "./ci-reliability.ts";
import { writeReport } from "./core.ts";
import { daqCommand } from "./daq-cli.ts";
import { decisionAtlasCommand } from "./decision-atlas-cli.ts";
import { entryMain } from "./entry.ts";
import { fleetAuthorityGraph } from "./fleet-authority-graph.ts";
import { fleetRenovateReport } from "./fleet-renovate.ts";
import { reconcileFleetSourceDependencies } from "./fleet-source-deps.ts";
import { formatHotspots, hotspotEvidence } from "./hotspots.ts";
import type { ResultEnvelope } from "./model.ts";
import { nextSliceCommand } from "./next-slice.ts";
import { pageCost } from "./page-cost-run.ts";
import { formatPageCost, type PageCostData } from "./page-cost.ts";
import { performanceAcceptance } from "./performance-acceptance.ts";
import {
  formatPerformanceApplicability,
  performanceApplicability,
  fleetPerformanceApplicability,
} from "./performance-applicability.ts";
import { performanceHistory } from "./performance-history.ts";
import { pullRequestIntegrationReceipt } from "./pr-integration-receipt.ts";
import {
  fleetRepositoryContracts,
  repositoryContractCommand,
} from "./repository-contract-verification.ts";
import { fleetRepositoryHygiene, repositoryHygiene } from "./repository-hygiene.ts";
import { repositoryRoot } from "./shared.ts";
import { formatSizeEvidence, sizeEvidence } from "./size-evidence.ts";
import { sourceDependencies } from "./source-deps.ts";
import { verifySourceDependencyGraph } from "./source-graph.ts";
import { formatWorkComplexity, workComplexityEvidence } from "./work-complexity.ts";
import { workContractBindings } from "./work-contract-bindings.ts";

function option(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) {
    return undefined;
  }
  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

/** Every value of an option that may come several times. */
function options(argv: string[], name: string): string[] {
  return argv.flatMap((value, index) => {
    const next = argv[index + 1];
    return value === `--${name}` && next && !next.startsWith("--") ? [next] : [];
  });
}

function exitCode(status: ResultEnvelope<Record<string, unknown>>["status"]): number {
  if (status === "passed") {
    return 0;
  }
  if (status === "failed") {
    return 1;
  }
  if (status === "unavailable") {
    return 2;
  }
  return 3;
}

function print(result: ResultEnvelope<Record<string, unknown>>, compact: boolean): number {
  console.log(JSON.stringify(result, null, compact ? 0 : 2));
  return exitCode(result.status);
}

function writeOptionalReport(
  root: string,
  argv: string[],
  result: ResultEnvelope<Record<string, unknown>>,
): void {
  const report = option(argv, "report");
  if (report) {
    writeReport(result, resolve(root, report));
  }
}

function usage(): number {
  console.error(`Additional agent-work commands:
  coding-tooling agent summary [--root <path>] [--json]
  coding-tooling agent task-packet <path> [--root <path>] [--json]
  coding-tooling agent verify <path> [--root <path>] [--report <path>] [--json]
  coding-tooling agent handoff <path> --verification-report <path> [--root <path>] [--report <path>] [--json]
  coding-tooling next [--root <path>] [--json]
  coding-tooling pr receipt <number> [--expected-head <sha>] [--expected-base <sha>] [--root <path>] [--json]
  coding-tooling source-deps <prepare|activate|status|smoke|restore|deactivate> [--config <path>] [--root <path>] [--json]
  coding-tooling source-deps verify-graph [--config <path>] [--root <path>] [--json]
  coding-tooling fleet authority-graph [--root <path>] [--json]
  coding-tooling fleet renovate [--root <path>] [--repo owner/name ...] [--json]
  coding-tooling repository contract [--root <path>] [--execute] [--json]
  coding-tooling repository hygiene [--root <path>] [--apply] [--json]
  coding-tooling fleet hygiene [--root <path>] [--json]
  coding-tooling hotspots [--root <path>] [--days <n>] [--min-commits <n>] [--min-lines <n>] [--json]
  coding-tooling ci durations [--repo owner/name] [--workflow <name>] [--runs <n>] [--branch <name> | --any-branch] [--event <name>] [--json]
  coding-tooling ci reliability [--repo owner/name] [--workflow <name>] [--days <n> | --since <date> [--until <date>]] [--max-runs <n>] [--branch <name>] [--event <name>] [--annotations <path>] [--json]
  coding-tooling performance size [--root <path>] [--baseline <path>] [--report <path>] [--json]
  coding-tooling performance page <folder | address> [--against <folder | address>] [--query <text>] [--press <button> ...] [--ready <expression>] [--timeout <seconds>] [--json]
  coding-tooling performance applicability [--root <path>] [--json]
  coding-tooling performance work [--root <path>] [--evidence <path>] [--json]
  coding-tooling performance bindings [--root <path>] [--json]
  coding-tooling performance history [--root <path>] [--json]
  coding-tooling performance acceptance [--root <path>] [--evidence <path>] [--score <path>] [--json]
  coding-tooling fleet performance [--root <path>] [--json]
  coding-tooling fleet contracts [--root <path>] [--execute] [--json]
  coding-tooling fleet source-deps reconcile [--apply] [--root <path>] [--json]`);
  return 2;
}

function validFlags(
  argv: string[],
  start: number,
  valueFlags: Set<string>,
  booleanFlags: Set<string> = new Set(),
  strictPositionals = false,
): boolean {
  const allowed = new Set(["--json", ...valueFlags, ...booleanFlags]);
  for (let index = start; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (!value.startsWith("--")) {
      if (strictPositionals) {
        return false;
      }
      continue;
    }
    if (!allowed.has(value)) {
      return false;
    }
    if (valueFlags.has(value)) {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) {
        return false;
      }
      index += 1;
    }
  }
  return true;
}

/** What a page asks of WebGL 2, for people or as JSON (docs/page-cost.md). */
async function pageCostCommand(argv: string[], compact: boolean): Promise<number> {
  const result = await pageCost({
    page: argv[2]!,
    against: option(argv, "against"),
    query: option(argv, "query"),
    press: options(argv, "press"),
    ready: option(argv, "ready"),
    timeout: Number(option(argv, "timeout") ?? 300),
  });
  if (compact) {
    console.log(JSON.stringify(result));
  } else if (result.status === "passed") {
    console.log(formatPageCost(result.data as PageCostData));
  }
  for (const { message } of result.diagnostics) {
    console.error(message);
  }
  return exitCode(result.status);
}

export function routerMain(argv = process.argv.slice(2)): number | Promise<number> {
  const compact = argv.includes("--json");
  const root = resolve(
    option(argv, "root") ??
      (argv[0] === "performance" && argv[1] === "bindings" ? process.cwd() : repositoryRoot()),
  );

  if (argv[0] === "decision-atlas") {
    return decisionAtlasCommand(argv.slice(1));
  }
  if (argv[0] === "daq") {
    return daqCommand(argv.slice(1));
  }

  if (argv[0] === "agent") {
    const action = argv[1];
    if (action === "summary") {
      if (!validFlags(argv, 2, new Set(["--root"]))) {
        return usage();
      }
      return print(agentSummaryCommand(root), compact);
    }
    const packetPath = argv[2];
    if (!packetPath || packetPath.startsWith("--")) {
      return usage();
    }
    if (action === "task-packet") {
      if (!validFlags(argv, 3, new Set(["--root"]))) {
        return usage();
      }
      return print(taskPacketCommand(root, packetPath), compact);
    }
    if (action === "verify") {
      if (!validFlags(argv, 3, new Set(["--root", "--report"]))) {
        return usage();
      }
      const result = agentVerificationCommand(root, packetPath);
      writeOptionalReport(root, argv, result);
      return print(result, compact);
    }
    if (action === "handoff") {
      if (
        !validFlags(argv, 3, new Set(["--root", "--report", "--verification-report"])) ||
        !option(argv, "verification-report")
      ) {
        return usage();
      }
      const result = agentHandoffCommand(root, packetPath, option(argv, "verification-report")!);
      writeOptionalReport(root, argv, result);
      return print(result, compact);
    }
    return usage();
  }

  if (argv[0] === "next") {
    if (!validFlags(argv, 1, new Set(["--root"]))) {
      return usage();
    }
    return print(nextSliceCommand(root), compact);
  }

  if (argv[0] === "pr" && argv[1] === "receipt") {
    const prNumber = Number(argv[2]);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return usage();
    }
    if (!validFlags(argv, 3, new Set(["--root", "--expected-head", "--expected-base"]))) {
      return usage();
    }
    return print(
      pullRequestIntegrationReceipt(root, prNumber, {
        expectedHeadSha: option(argv, "expected-head"),
        expectedBaseSha: option(argv, "expected-base"),
      }),
      compact,
    );
  }

  if (argv[0] === "source-deps" && argv[1] !== "verify-graph") {
    const action = argv[1];
    if (
      action !== "prepare" &&
      action !== "activate" &&
      action !== "status" &&
      action !== "smoke" &&
      action !== "restore" &&
      action !== "deactivate"
    ) {
      return usage();
    }
    if (!validFlags(argv, 2, new Set(["--root", "--config"]))) {
      return usage();
    }
    let normalizedAction: Parameters<typeof sourceDependencies>[1];
    if (action === "prepare") {
      normalizedAction = "activate";
    } else if (action === "restore") {
      normalizedAction = "deactivate";
    } else {
      normalizedAction = action;
    }
    return print(sourceDependencies(root, normalizedAction, option(argv, "config")), compact);
  }

  if (argv[0] === "source-deps" && argv[1] === "verify-graph") {
    if (!validFlags(argv, 2, new Set(["--root", "--config"]))) {
      return usage();
    }
    return print(verifySourceDependencyGraph(root, option(argv, "config")), compact);
  }

  if (argv[0] === "fleet" && argv[1] === "authority-graph") {
    if (!validFlags(argv, 2, new Set(["--root"]))) {
      return usage();
    }
    return print(fleetAuthorityGraph(root), compact);
  }

  if (argv[0] === "fleet" && argv[1] === "renovate") {
    if (!validFlags(argv, 2, new Set(["--root", "--repo"]), new Set(), true)) {
      return usage();
    }
    const repositories = argv.flatMap((value, index) =>
      value === "--repo" && index >= 2 ? [argv[index + 1]!] : [],
    );
    if (repositories.some((value) => !/^[\w.-]+\/[\w.-]+$/.test(value))) {
      return usage();
    }
    return print(
      fleetRenovateReport(root, repositories.length > 0 ? { repositories } : {}),
      compact,
    );
  }

  if (argv[0] === "repository" && argv[1] === "hygiene") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(["--apply"]), true)) {
      return usage();
    }
    return print(repositoryHygiene(root, { apply: argv.includes("--apply") }), compact);
  }

  if (argv[0] === "fleet" && argv[1] === "hygiene") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(), true)) {
      return usage();
    }
    return print(fleetRepositoryHygiene(root), compact);
  }

  if (argv[0] === "repository" && argv[1] === "contract") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(["--execute"]), true)) {
      return usage();
    }
    return print(repositoryContractCommand(root, { execute: argv.includes("--execute") }), compact);
  }

  if (argv[0] === "hotspots") {
    const numbers = ["days", "min-commits", "min-lines"] as const;
    if (
      !validFlags(
        argv,
        1,
        new Set(["--root", ...numbers.map((name) => `--${name}`)]),
        new Set(),
        true,
      )
    ) {
      return usage();
    }
    const values = numbers.map((name) => option(argv, name));
    if (values.some((value) => value !== undefined && !/^[1-9]\d*$/.test(value))) {
      return usage();
    }
    const [days, minCommits, minLines] = values.map((value) =>
      value === undefined ? undefined : Number(value),
    );
    const result = hotspotEvidence(root, {
      ...(days === undefined ? {} : { days }),
      ...(minCommits === undefined ? {} : { minCommits }),
      ...(minLines === undefined ? {} : { minLines }),
    });
    if (compact) {
      return print(result, compact);
    }
    console.log(formatHotspots(result.data));
    for (const diagnostic of result.diagnostics) {
      console.error(diagnostic.message);
    }
    return exitCode(result.status);
  }

  if (argv[0] === "ci" && argv[1] === "durations") {
    if (
      !validFlags(
        argv,
        2,
        new Set(["--root", "--repo", "--workflow", "--runs", "--branch", "--event"]),
        new Set(["--any-branch"]),
        true,
      )
    ) {
      return usage();
    }
    const repo = option(argv, "repo");
    const runs = option(argv, "runs");
    const workflow = option(argv, "workflow");
    const branch = option(argv, "branch");
    const event = option(argv, "event");
    const anyBranch = argv.includes("--any-branch");
    if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      return usage();
    }
    if (runs !== undefined && !(/^[1-9]\d*$/.test(runs) && Number(runs) <= 100)) {
      return usage();
    }
    if (anyBranch && branch !== undefined) {
      return usage();
    }
    const result = ciDurations(root, {
      ...(repo === undefined ? {} : { repo }),
      ...(runs === undefined ? {} : { runs: Number(runs) }),
      ...(workflow === undefined ? {} : { workflow }),
      ...(branch === undefined ? {} : { branch }),
      ...(event === undefined ? {} : { event }),
      ...(anyBranch ? { anyBranch } : {}),
    });
    if (compact) {
      return print(result, compact);
    }
    console.log(formatCiDurations(result.data));
    for (const diagnostic of result.diagnostics) {
      console.error(diagnostic.message);
    }
    return exitCode(result.status);
  }

  if (argv[0] === "ci" && argv[1] === "reliability") {
    if (
      !validFlags(
        argv,
        2,
        new Set([
          "--root",
          "--repo",
          "--workflow",
          "--days",
          "--since",
          "--until",
          "--max-runs",
          "--branch",
          "--event",
          "--annotations",
        ]),
        new Set(),
        true,
      )
    ) {
      return usage();
    }
    const repo = option(argv, "repo");
    const workflow = option(argv, "workflow");
    const days = option(argv, "days");
    const since = option(argv, "since");
    const until = option(argv, "until");
    const maxRuns = option(argv, "max-runs");
    const branch = option(argv, "branch");
    const event = option(argv, "event");
    const annotationsPath = option(argv, "annotations");
    const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
    if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      return usage();
    }
    if (days !== undefined && !(/^[1-9]\d*$/.test(days) && Number(days) <= 365)) {
      return usage();
    }
    if (maxRuns !== undefined && !(/^[1-9]\d*$/.test(maxRuns) && Number(maxRuns) <= 1000)) {
      return usage();
    }
    if (days !== undefined && since !== undefined) {
      return usage();
    }
    if (until !== undefined && since === undefined) {
      return usage();
    }
    if ((since !== undefined && !isDate(since)) || (until !== undefined && !isDate(until))) {
      return usage();
    }
    const result = ciReliability(root, {
      ...(repo === undefined ? {} : { repo }),
      ...(workflow === undefined ? {} : { workflow }),
      ...(days === undefined ? {} : { days: Number(days) }),
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
      ...(maxRuns === undefined ? {} : { maxRuns: Number(maxRuns) }),
      ...(branch === undefined ? {} : { branch }),
      ...(event === undefined ? {} : { event }),
      ...(annotationsPath === undefined ? {} : { annotationsPath }),
    });
    if (compact) {
      return print(result, compact);
    }
    if (result.status === "passed") {
      console.log(formatCiReliability(result.data));
    } else {
      for (const diagnostic of result.diagnostics) {
        console.error(diagnostic.message);
      }
    }
    return exitCode(result.status);
  }

  if (argv[0] === "performance" && argv[1] === "page") {
    const values = new Set(["--against", "--query", "--press", "--ready", "--timeout"]);
    const timed = Number(option(argv, "timeout") ?? 300) > 0;
    if (
      !argv[2] ||
      argv[2].startsWith("--") ||
      !timed ||
      !validFlags(argv, 3, values, new Set(), true)
    ) {
      return usage();
    }
    return pageCostCommand(argv, compact);
  }
  if (argv[0] === "performance" && argv[1] === "size") {
    if (!validFlags(argv, 2, new Set(["--root", "--baseline", "--report"]), new Set(), true)) {
      return usage();
    }
    const baseline = option(argv, "baseline");
    const result = sizeEvidence(root, baseline === undefined ? {} : { baseline });
    writeOptionalReport(root, argv, result);
    if (compact) {
      return print(result, compact);
    }
    console.log(formatSizeEvidence(result.data));
    for (const diagnostic of result.diagnostics) {
      console.error(diagnostic.message);
    }
    return exitCode(result.status);
  }
  if (argv[0] === "performance" && argv[1] === "work") {
    if (!validFlags(argv, 2, new Set(["--root", "--evidence"]), new Set(), true)) {
      return usage();
    }
    const evidence = option(argv, "evidence");
    const result = workComplexityEvidence(
      root,
      evidence === undefined ? {} : { evidence: resolve(evidence) },
    );
    if (compact) {
      return print(result, compact);
    }
    console.log(formatWorkComplexity(result.data));
    for (const diagnostic of result.diagnostics) {
      console.error(diagnostic.message);
    }
    return exitCode(result.status);
  }
  if (argv[0] === "performance" && argv[1] === "bindings") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(), true)) {
      return usage();
    }
    return print(workContractBindings(root), compact);
  }
  if (argv[0] === "performance" && argv[1] === "history") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(), true)) {
      return usage();
    }
    return print(performanceHistory(root), compact);
  }
  if (argv[0] === "performance" && argv[1] === "acceptance") {
    if (!validFlags(argv, 2, new Set(["--root", "--evidence", "--score"]), new Set(), true)) {
      return usage();
    }
    const evidence = option(argv, "evidence");
    const score = option(argv, "score");
    return print(
      performanceAcceptance(root, {
        ...(evidence === undefined ? {} : { evidence: resolve(evidence) }),
        ...(score === undefined ? {} : { score: resolve(score) }),
      }),
      compact,
    );
  }
  if (argv[0] === "performance" && argv[1] === "applicability") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(), true)) {
      return usage();
    }
    const result = performanceApplicability(root);
    if (compact) {
      return print(result, compact);
    }
    console.log(formatPerformanceApplicability(result.data));
    for (const diagnostic of result.diagnostics) {
      console.error(diagnostic.message);
    }
    return exitCode(result.status);
  }
  if (argv[0] === "fleet" && argv[1] === "performance") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(), true)) {
      return usage();
    }
    return print(fleetPerformanceApplicability(root), compact);
  }
  if (argv[0] === "fleet" && argv[1] === "contracts") {
    if (!validFlags(argv, 2, new Set(["--root"]), new Set(["--execute"]), true)) {
      return usage();
    }
    return print(fleetRepositoryContracts(root, { execute: argv.includes("--execute") }), compact);
  }

  if (argv[0] === "fleet" && argv[1] === "source-deps" && argv[2] === "reconcile") {
    if (!validFlags(argv, 3, new Set(["--root"]), new Set(["--apply"]))) {
      return usage();
    }
    return print(
      reconcileFleetSourceDependencies(root, { apply: argv.includes("--apply") }),
      compact,
    );
  }

  return entryMain(argv);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  process.exitCode = await routerMain();
}
