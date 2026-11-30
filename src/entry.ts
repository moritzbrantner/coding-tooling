#!/usr/bin/env bun

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { analyzeRepository } from "./analysis.ts";
import { artifactReuseEconomics } from "./artifact-reuse-economics.ts";
import { calibrationCommand, type CalibrationEnvelope } from "./calibration.ts";
import { main } from "./cli.ts";
import { writeReport } from "./core.ts";
import {
  baselineFindings,
  deferFinding,
  findingCommand,
  findingsCommand,
  resumeFinding,
  scaffoldFinding,
  type ExpectationEnvelope,
  type FindingState,
} from "./expectations.ts";
import { verifyFinding } from "./finding-verification.ts";
import { foundationAudit } from "./foundation-audit.ts";
import { fleetMergeReadiness } from "./merge-readiness.ts";
import type { ResultStatus } from "./model.ts";
import { activatePullRequestAutoMerge } from "./pr-auto-merge.ts";
import type { MergeMethod } from "./pr.ts";
import { pullRequestMergeEligibility } from "./pr-eligibility.ts";
import { publicContractCommand } from "./public-contract.ts";
import { remediationPlanCommand } from "./remediation-plan.ts";
import { fleetAudit, repositoryMetadataCommand } from "./repository-metadata.ts";
import { repositoryProgressScoreCommand } from "./repository-progress-score.ts";
import { repositoryEvidenceCommand } from "./repository-evidence.ts";
import { repositoryRoot } from "./shared.ts";
import { workflowProfileAudit } from "./workflow-profile-audit.ts";

function resultExitCode(status: ResultStatus): number {
  if (status === "passed") {
    return 0;
  }
  if (status === "failed") {
    return 1;
  }
  return status === "unavailable" ? 2 : 3;
}

function expectationExitCode(
  status: ExpectationEnvelope["status"] | CalibrationEnvelope["status"],
): number {
  return resultExitCode(status);
}

function option(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) {
    return undefined;
  }
  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function expectationUsage(): never {
  console.error(`Usage:
  coding-tooling analyze [--json]
  coding-tooling artifact-reuse [--receipt <path>] [--json]
  coding-tooling score [--validation-report <path>] [--json]
  coding-tooling remediation plan [--include-baseline] [--json]
  coding-tooling findings [--new|--baseline] [--all] [--json]
  coding-tooling finding <finding-id> [--json]
  coding-tooling finding verify <finding-id> [--json]
  coding-tooling defer <finding-id> --reason <text> [--json]
  coding-tooling resume <finding-id> [--json]
  coding-tooling baseline [--json]
  coding-tooling scaffold <finding-id> [--json]
  coding-tooling calibration [--json]
  coding-tooling foundation audit [--root <path>] [--json]
  coding-tooling workflow-profile audit [--root <path>] [--json]
  coding-tooling repository metadata [--root <path>] [--json]
  coding-tooling repository evidence [--root <path>] [--validation-report <path>] [--contract-report <path>] [--json]
  coding-tooling fleet <audit|readiness> [--root <path>] [--json]
  coding-tooling pr eligibility <number> [--expected-head <sha>] [--expected-base <sha>] [--json]
  coding-tooling pr auto-merge <number> --expected-head <sha> --expected-base <sha> [--merge-method <squash|merge|rebase>] [--dry-run] [--json]
  coding-tooling contract <discover|verify> [--config <path>] [--report <path>] [--json]`);
  process.exit(2);
}

export function entryMain(argv = process.argv.slice(2)): number {
  const command = argv[0];
  if (command === "artifact-reuse") {
    const knownFlags = new Set(["--json", "--receipt"]);
    for (let index = 1; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--receipt") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const result = artifactReuseEconomics(repositoryRoot(), {
      receiptPath: option(argv, "receipt"),
    });
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "contract") {
    const action = argv[1] ?? "verify";
    if (action !== "discover" && action !== "verify") {
      return expectationUsage();
    }
    const knownFlags = new Set(["--json", "--config", "--report"]);
    for (let index = 2; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--")) {
        continue;
      }
      if (!knownFlags.has(value)) {
        return expectationUsage();
      }
      if ((value === "--config" || value === "--report") && !argv[index + 1]) {
        return expectationUsage();
      }
      if (value === "--config" || value === "--report") {
        index += 1;
      }
    }
    const root = repositoryRoot();
    const result = publicContractCommand(root, {
      configPath: option(argv, "config"),
      execute: action === "verify",
    });
    const report = option(argv, "report");
    if (report) {
      writeReport(result, resolve(root, report));
    }
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "analyze") {
    if (argv.slice(1).some((value) => value !== "--json")) {
      return expectationUsage();
    }
    const result = analyzeRepository(repositoryRoot());
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "score") {
    const knownFlags = new Set(["--json", "--validation-report"]);
    for (let index = 1; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--validation-report") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const result = repositoryProgressScoreCommand(repositoryRoot(), {
      validationReportPath: option(argv, "validation-report"),
    });
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "remediation") {
    if (argv[1] !== "plan") {
      return expectationUsage();
    }
    const unknown = argv
      .slice(2)
      .filter((value) => !["--include-baseline", "--json"].includes(value));
    if (unknown.length > 0) {
      return expectationUsage();
    }
    const result = remediationPlanCommand(repositoryRoot(), {
      includeBaseline: argv.includes("--include-baseline"),
    });
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "foundation") {
    if (argv[1] !== "audit") {
      return expectationUsage();
    }
    const knownFlags = new Set(["--json", "--root"]);
    for (let index = 2; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--root") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const targetRoot = resolve(option(argv, "root") ?? repositoryRoot());
    const result = foundationAudit(targetRoot);
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "workflow-profile") {
    if (argv[1] !== "audit") {
      return expectationUsage();
    }
    const knownFlags = new Set(["--json", "--root"]);
    for (let index = 2; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--root") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const targetRoot = resolve(option(argv, "root") ?? repositoryRoot());
    const result = workflowProfileAudit(targetRoot);
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "repository") {
    const action = argv[1];
    if (action !== "metadata" && action !== "evidence") {
      return expectationUsage();
    }
    const knownFlags = new Set(
      action === "evidence"
        ? ["--json", "--root", "--validation-report", "--contract-report"]
        : ["--json", "--root"],
    );
    for (let index = 2; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--root" || value === "--validation-report" || value === "--contract-report") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const targetRoot = resolve(option(argv, "root") ?? repositoryRoot());
    const result =
      action === "metadata"
        ? repositoryMetadataCommand(targetRoot)
        : repositoryEvidenceCommand(targetRoot, {
            validationReportPath: option(argv, "validation-report"),
            publicContractReportPath: option(argv, "contract-report"),
          });
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "fleet") {
    const action = argv[1];
    if (action !== "audit" && action !== "readiness") {
      return expectationUsage();
    }
    const knownFlags = new Set(["--json", "--root"]);
    for (let index = 2; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--root") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const targetRoot = resolve(option(argv, "root") ?? resolve(repositoryRoot(), ".."));
    const result = action === "audit" ? fleetAudit(targetRoot) : fleetMergeReadiness(targetRoot);
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "pr" && argv[1] === "auto-merge") {
    const prNumber = Number(argv[2]);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return expectationUsage();
    }
    const knownFlags = new Set([
      "--json",
      "--expected-head",
      "--expected-base",
      "--merge-method",
      "--dry-run",
    ]);
    for (let index = 3; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (
        value === "--expected-head" ||
        value === "--expected-base" ||
        value === "--merge-method"
      ) {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const mergeMethod = option(argv, "merge-method");
    if (mergeMethod && !["squash", "merge", "rebase"].includes(mergeMethod)) {
      return expectationUsage();
    }
    const result = activatePullRequestAutoMerge(repositoryRoot(), prNumber, {
      expectedHeadSha: option(argv, "expected-head"),
      expectedBaseSha: option(argv, "expected-base"),
      mergeMethod: mergeMethod as MergeMethod | undefined,
      dryRun: argv.includes("--dry-run"),
    });
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (command === "pr" && argv[1] === "eligibility") {
    const prNumber = Number(argv[2]);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return expectationUsage();
    }
    const knownFlags = new Set(["--json", "--expected-head", "--expected-base"]);
    for (let index = 3; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--expected-head" || value === "--expected-base") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    const result = pullRequestMergeEligibility(repositoryRoot(), prNumber, {
      expectedHeadSha: option(argv, "expected-head"),
      expectedBaseSha: option(argv, "expected-base"),
    });
    console.log(JSON.stringify(result, null, argv.includes("--json") ? 0 : 2));
    return resultExitCode(result.status);
  }

  if (
    command !== "findings" &&
    command !== "finding" &&
    command !== "defer" &&
    command !== "resume" &&
    command !== "baseline" &&
    command !== "scaffold" &&
    command !== "calibration"
  ) {
    return main(argv);
  }

  const root = repositoryRoot();
  const compact = argv.includes("--json");
  let result: ExpectationEnvelope | CalibrationEnvelope;
  if (command === "calibration") {
    if (argv.slice(1).some((value) => value !== "--json")) {
      return expectationUsage();
    }
    result = calibrationCommand(root);
  } else if (command === "findings") {
    const onlyNew = argv.includes("--new");
    const onlyBaseline = argv.includes("--baseline");
    const includeSuppressed = argv.includes("--all");
    const unknown = argv
      .slice(1)
      .filter((value) => !["--new", "--baseline", "--all", "--json"].includes(value));
    if (unknown.length > 0 || (onlyNew && onlyBaseline)) {
      return expectationUsage();
    }
    let state: FindingState | undefined;
    if (onlyNew) {
      state = "new";
    } else if (onlyBaseline) {
      state = "baseline";
    } else {
      state = undefined;
    }
    result = findingsCommand(root, { state, includeSuppressed });
  } else if (command === "finding") {
    if (argv[1] === "verify") {
      const id = argv[2];
      if (!id || argv.slice(3).some((value) => value !== "--json")) {
        return expectationUsage();
      }
      result = verifyFinding(root, id);
    } else {
      const id = argv[1];
      if (!id || argv.slice(2).some((value) => value !== "--json")) {
        return expectationUsage();
      }
      result = findingCommand(root, id);
    }
  } else if (command === "defer") {
    const id = argv[1];
    const reason = option(argv, "reason");
    const knownFlags = new Set(["--json", "--reason"]);
    for (let index = 2; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (!value.startsWith("--") || !knownFlags.has(value)) {
        return expectationUsage();
      }
      if (value === "--reason") {
        if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) {
          return expectationUsage();
        }
        index += 1;
      }
    }
    if (!id || !reason) {
      return expectationUsage();
    }
    result = deferFinding(root, id, reason);
  } else if (command === "resume") {
    const id = argv[1];
    if (!id || argv.slice(2).some((value) => value !== "--json")) {
      return expectationUsage();
    }
    result = resumeFinding(root, id);
  } else if (command === "baseline") {
    if (argv.slice(1).some((value) => value !== "--json")) {
      return expectationUsage();
    }
    result = baselineFindings(root);
  } else {
    const id = argv[1];
    if (!id || argv.slice(2).some((value) => value !== "--json")) {
      return expectationUsage();
    }
    result = scaffoldFinding(root, id);
  }

  console.log(JSON.stringify(result, null, compact ? 0 : 2));
  return expectationExitCode(result.status);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  process.exitCode = entryMain();
}
