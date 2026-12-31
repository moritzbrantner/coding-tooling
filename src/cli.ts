#!/usr/bin/env bun

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { adoptionPortfolio } from "./adoption-portfolio.ts";
import { adoptionCommand } from "./adoption.ts";
import { agentCapabilitiesCommand } from "./agent-capabilities.ts";
import { agentEvalsCommand } from "./agent-evals.ts";
import { bootstrapRepository } from "./bootstrap.ts";
import { conformanceReport } from "./conformance.ts";
import { conventionRegistryCommand } from "./convention-registry.ts";
import { resolveConventions, resolveConventionSource } from "./conventions.ts";
import { convergenceRuleModes, type ConvergenceRuleMode } from "./convergence-rule-policy.ts";
import { convergenceRulesCommand } from "./convergence-rules.ts";
import { convergeRepository } from "./convergence.ts";
import { affected, check, doctor, inspect, planEnvelope, runPlan, writeReport } from "./core.ts";
import { auditDependencies } from "./dependency-audit.ts";
import { inspectDependencies } from "./dependency-inspection.ts";
import { resolveDependencies } from "./dependency-resolution.ts";
import {
  expectedEnvironmentFingerprint,
  type EnvironmentFingerprintProfile,
} from "./environment-fingerprint.ts";
import { generateEnvironmentScript } from "./environment-script.ts";
import { verifyEnvironmentFingerprint } from "./environment-verification.ts";
import { executeGeneratorCommand } from "./generator-execution.ts";
import { generatorCommand } from "./generators.ts";
import { dependencyInstallPlan, prepareDependencies } from "./install-plan.ts";
import { capabilities, type Capability, type ResultEnvelope } from "./model.ts";
import { normalizeRepository } from "./normalization.ts";
import { integratePullRequest, type MergeMethod, type RemoteChecksPolicy } from "./pr.ts";
import { repositoryRoot } from "./shared.ts";
import { sourceDependencies } from "./source-deps.ts";
import { inspectTaskContext } from "./task-inspection.ts";

type OptionValue = string | boolean | string[];
type Options = Record<string, OptionValue>;

type PlannedCheckView = {
  capability?: unknown;
  component?: unknown;
  components?: unknown;
};

function parse(argv: string[]): { command?: string; positional: string[]; options: Options } {
  const [command, ...rest] = argv;
  const positional: string[] = [];
  const options: Options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = rest[index + 1];
    if (!next || next.startsWith("--")) {
      options[key] = true;
    } else {
      const previous = options[key];
      if (typeof previous === "string") {
        options[key] = [previous, next];
      } else if (Array.isArray(previous)) {
        options[key] = [...previous, next];
      } else {
        options[key] = next;
      }
      index += 1;
    }
  }
  return { command, positional, options };
}

function stringOption(options: Options, name: string): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

function stringOptions(options: Options, name: string): string[] {
  const value = options[name];
  if (typeof value === "string") {
    return [value];
  }
  return Array.isArray(value) ? value : [];
}

function generatorInputs(options: Options): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const value of stringOptions(options, "input")) {
    const separator = value.indexOf("=");
    if (separator <= 0) {
      return undefined;
    }
    const name = value.slice(0, separator);
    if (Object.prototype.hasOwnProperty.call(result, name)) {
      return undefined;
    }
    result[name] = value.slice(separator + 1);
  }
  return result;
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

function plannedCheckComponent(planned: PlannedCheckView): string {
  if (
    Array.isArray(planned.components) &&
    planned.components.every((name) => typeof name === "string")
  ) {
    return planned.components.join(", ");
  }
  return typeof planned.component === "string" ? planned.component : "repository";
}

function convergenceRuleModeForAction(
  action: "enable" | "disable" | "suggest",
): ConvergenceRuleMode {
  if (action === "enable") {
    return "apply";
  }
  return action === "disable" ? "disabled" : "suggest";
}

function reportPullRequestIntegrationStart(
  root: string,
  prNumber: number,
  tier: string,
  remoteChecks: RemoteChecksPolicy,
  dryRun: boolean,
): void {
  console.error(`PR #${prNumber} integration${dryRun ? " dry run" : ""} started.`);
  console.error(
    "  Checking the worktree, fetching the exact PR head and target branch, then testing a synthetic merge.",
  );
  const plan = planEnvelope(root, tier);
  const checks = Array.isArray(plan.data.checks) ? (plan.data.checks as PlannedCheckView[]) : [];
  if (checks.length > 0) {
    console.error(
      `  Local ${tier} pipeline: ${checks.length} planned check${checks.length === 1 ? "" : "s"}:`,
    );
    for (const check of checks) {
      const component = plannedCheckComponent(check);
      const capability = typeof check.capability === "string" ? check.capability : "unknown";
      console.error(`    - ${component}: ${capability}`);
    }
  } else {
    console.error(`  Local ${tier} pipeline plan could not enumerate checks before execution.`);
  }
  console.error(
    `  Hosted GitHub checks: ${remoteChecks === "advisory" ? "advisory" : "required"}.`,
  );
  console.error(
    "  Local validation can take several minutes. Final JSON is printed when the operation finishes.",
  );
}

function reportPullRequestIntegrationResult(
  prNumber: number,
  result: ResultEnvelope<Record<string, unknown>>,
  dryRun: boolean,
): void {
  const seconds = (result.durationMs / 1000).toFixed(1);
  console.error(`PR #${prNumber} integration finished: ${result.status} (${seconds}s).`);
  const pipeline = result.data.pipeline;
  if (pipeline && typeof pipeline === "object" && "status" in pipeline) {
    const status = (pipeline as { status?: unknown }).status;
    if (typeof status === "string") {
      console.error(`  Local pipeline: ${status}.`);
    }
  }
  if (result.status === "passed" && dryRun) {
    console.error("  Dry run passed; no merge was attempted.");
  }
  for (const diagnostic of result.diagnostics) {
    const label = diagnostic.code ? `${diagnostic.code}: ` : "";
    console.error(`  ${label}${diagnostic.message}`);
  }
}

function usage(): never {
  console.error(`Usage:
  coding-tooling inspect [--target <path>...] [--component <name>...] [--task-kind <kind>] [--task-context] [--policy-context <path>] [--config <path>] [--root <path>] [--json]
  coding-tooling check <capability> [--component <name>] [--json]
  coding-tooling affected [--base <git-ref>] [--json]
  coding-tooling doctor [--json]
  coding-tooling conformance [--config <path>] [--json]
  coding-tooling bootstrap <plan|apply> [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling adoption plan [--root <path>] [--target <path> ...] [--proposal <file>] [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling adoption apply <group> --approval <hash> [--root <path>] [--proposal <file>] [--normalize] [--tier <name> | --skip-validation] [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling adoption portfolio (--fleet-root <dir> | --repo <path> ...) [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling environment <fingerprint|verify> [--profile <default|source-development>] [--json]
  coding-tooling environment generate [--check] [--json]
  coding-tooling plan --tier <name> [--component <name>] [--config <path>] [--json]
  coding-tooling run --tier <name> [--component <name>] [--config <path>] [--report <path>] [--strict] [--json]
  coding-tooling install <plan|prepare> --tier <name> [--component <name>] [--config <path>] [--json]
  coding-tooling pr integrate <number> [--tier <name>] [--merge-method <squash|merge|rebase>] [--remote <name>] [--remote-checks <required|advisory>] [--dry-run] [--json]
  coding-tooling source-deps <activate|status|deactivate> [--config <path>] [--json]
  coding-tooling dependencies audit [--config <path>] [--strict] [--json]
  coding-tooling dependencies inspect [--component <name>] [--config <path>] [--json]
  coding-tooling dependencies resolve [--static] [--strict] [--json]
  coding-tooling agent-capabilities <validate|catalog|profile> [profile-name] [--root <path>] [--contracts-root <path>] [--json]
  coding-tooling agent-evals <validate|brief|criteria|report> [--case <id>] [--results <path>] [--root <path>] [--json]
  coding-tooling conventions init [module...] [--profile <name>] [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling conventions add <module...> [--profile <name>] [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling conventions check [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling conventions resolve [--root <path>] [--config <path>] [--conventions-root <path>] [--registry <path>] [--json]
  coding-tooling convergence rules list [--json]
  coding-tooling convergence rules describe <id> [--json]
  coding-tooling convergence rules set <id> <disabled|suggest|apply> [--json]
  coding-tooling convergence rules <enable|disable|suggest> <id> [--json]
  coding-tooling normalize [<path>... | --staged | --changed [--base <git-ref>]] [--json]
  coding-tooling converge [--include-baseline] [--max-rounds <n>] [--verify-tier <name>|--no-verify] [--json]
  coding-tooling generate list [--json]
  coding-tooling generate describe <id> [--json]
  coding-tooling generate plan <id> [--input name=value]... [--target <path>] [--json]
  coding-tooling generate <id> [--input name=value]... [--target <path>] [--dry-run] [--json]`);
  process.exit(2);
}

export function main(argv = process.argv.slice(2)): number {
  const { command, positional, options } = parse(argv);
  const root = repositoryRoot();
  let result: ResultEnvelope<Record<string, unknown>>;
  if (command === "inspect") {
    const valueFlags = new Set([
      "target",
      "component",
      "task-kind",
      "policy-context",
      "config",
      "root",
    ]);
    if (
      positional.length ||
      Object.entries(options).some(
        ([key, value]) =>
          (!valueFlags.has(key) && key !== "json" && key !== "task-context") ||
          (valueFlags.has(key) && typeof value !== "string" && !Array.isArray(value)),
      )
    ) {
      return usage();
    }
    for (const name of ["task-kind", "policy-context", "config", "root"]) {
      if (Array.isArray(options[name])) {
        return usage();
      }
    }
    if (
      (options.json !== undefined && options.json !== true) ||
      (options["task-context"] !== undefined && options["task-context"] !== true)
    ) {
      return usage();
    }
    const targetRoot = resolve(stringOption(options, "root") ?? root);
    const scoped = Object.keys(options).some((key) => key !== "root" && key !== "json");
    result = scoped
      ? inspectTaskContext(targetRoot, {
          targets: stringOptions(options, "target"),
          components: stringOptions(options, "component"),
          taskKind: stringOption(options, "task-kind"),
          configPath: stringOption(options, "config"),
          policyContextPath: stringOption(options, "policy-context"),
        })
      : inspect(targetRoot);
  } else if (command === "doctor") {
    result = doctor(root);
  } else if (command === "conformance") {
    result = conformanceReport({ root, configPath: stringOption(options, "config") });
  } else if (command === "bootstrap") {
    const action = positional[0];
    if (action !== "plan" && action !== "apply") {
      return usage();
    }
    result = bootstrapRepository(action, {
      root: resolve(stringOption(options, "root") ?? root),
      conventionsRoot: stringOption(options, "conventions-root"),
      registryPath: stringOption(options, "registry"),
    });
  } else if (command === "adoption") {
    const action = positional[0];
    const valueFlags: Record<string, Set<string>> = {
      plan: new Set(["root", "conventions-root", "registry", "target", "proposal"]),
      apply: new Set(["root", "conventions-root", "registry", "approval", "proposal", "tier"]),
      portfolio: new Set(["fleet-root", "repo", "conventions-root", "registry"]),
    };
    const repeatable = new Set(["target", "repo"]);
    const allowed = action ? valueFlags[action] : undefined;
    if (
      !allowed ||
      Object.entries(options).some(([key, value]) =>
        key === "json" || ((key === "skip-validation" || key === "normalize") && action === "apply")
          ? value !== true
          : !allowed.has(key) ||
            (typeof value !== "string" && !(repeatable.has(key) && Array.isArray(value))),
      ) ||
      positional.length !== (action === "apply" ? 2 : 1) ||
      (action === "apply" && !stringOption(options, "approval"))
    ) {
      return usage();
    }
    // Validation after apply enforces the rules in child steps, which must use the same source.
    const source = resolveConventionSource({
      root: stringOption(options, "root") ?? root,
      conventionsRoot: stringOption(options, "conventions-root"),
      registryPath: stringOption(options, "registry"),
    });
    if (source) {
      process.env.CODING_AGENT_CONVENTIONS_ROOT = source.root;
    }
    if (action === "portfolio") {
      result = adoptionPortfolio({
        fleetRoot: stringOption(options, "fleet-root"),
        repositories: stringOptions(options, "repo"),
        conventionsRoot: stringOption(options, "conventions-root"),
        registryPath: stringOption(options, "registry"),
      });
    } else {
      result = adoptionCommand(action as "plan" | "apply", {
        root: resolve(stringOption(options, "root") ?? root),
        conventionsRoot: stringOption(options, "conventions-root"),
        registryPath: stringOption(options, "registry"),
        group: positional[1],
        approval: stringOption(options, "approval"),
        targets: stringOptions(options, "target"),
        proposalPath: stringOption(options, "proposal"),
        validate: options["skip-validation"] !== true,
        normalize: options.normalize === true,
        tier: stringOption(options, "tier"),
      });
    }
  } else if (command === "environment") {
    const action = positional[0];
    const profile = stringOption(options, "profile") ?? "default";
    if (action === "generate") {
      if (
        positional.length > 1 ||
        Object.keys(options).some((key) => key !== "json" && key !== "check")
      ) {
        return usage();
      }
      result = generateEnvironmentScript(root, { check: Boolean(options.check) });
    } else if (
      (action !== "fingerprint" && action !== "verify") ||
      (profile !== "default" && profile !== "source-development")
    ) {
      return usage();
    } else {
      result =
        action === "fingerprint"
          ? expectedEnvironmentFingerprint(root, profile as EnvironmentFingerprintProfile)
          : verifyEnvironmentFingerprint(root, profile as EnvironmentFingerprintProfile);
    }
  } else if (command === "affected") {
    result = affected(root, stringOption(options, "base") ?? "HEAD");
  } else if (command === "check") {
    const capability = positional[0] as Capability | undefined;
    if (!capability || !capabilities.includes(capability)) {
      return usage();
    }
    result = check(root, capability, stringOption(options, "component"));
  } else if (command === "plan" || command === "run") {
    const tier = stringOption(options, "tier");
    if (!tier) {
      return usage();
    }
    const common = {
      root,
      tier,
      component: stringOption(options, "component"),
      configPath: stringOption(options, "config"),
    };
    result =
      command === "plan"
        ? planEnvelope(root, tier, common.component, common.configPath)
        : runPlan({ ...common, strict: Boolean(options.strict) });
    const report = stringOption(options, "report");
    if (report) {
      writeReport(result, resolve(root, report));
    }
  } else if (command === "install") {
    const action = positional[0];
    const tier = stringOption(options, "tier");
    if ((action !== "plan" && action !== "prepare") || !tier) {
      return usage();
    }
    const common = {
      root,
      tier,
      component: stringOption(options, "component"),
      configPath: stringOption(options, "config"),
    };
    result = action === "plan" ? dependencyInstallPlan(common) : prepareDependencies(common);
  } else if (command === "pr") {
    const action = positional[0];
    const prNumber = Number(positional[1]);
    const mergeMethodOption = stringOption(options, "merge-method");
    const remoteChecksOption = stringOption(options, "remote-checks");
    if (
      action !== "integrate" ||
      !Number.isInteger(prNumber) ||
      prNumber <= 0 ||
      (mergeMethodOption && !["squash", "merge", "rebase"].includes(mergeMethodOption)) ||
      (remoteChecksOption && !["required", "advisory"].includes(remoteChecksOption))
    ) {
      return usage();
    }
    const tier = stringOption(options, "tier") ?? "full";
    const remoteChecks = (remoteChecksOption ?? "advisory") as RemoteChecksPolicy;
    const dryRun = Boolean(options["dry-run"]);
    reportPullRequestIntegrationStart(root, prNumber, tier, remoteChecks, dryRun);
    result = integratePullRequest(root, prNumber, {
      tier,
      mergeMethod: mergeMethodOption as MergeMethod | undefined,
      remote: stringOption(options, "remote"),
      remoteChecks,
      dryRun,
    });
    reportPullRequestIntegrationResult(prNumber, result, dryRun);
  } else if (command === "source-deps") {
    const action = positional[0];
    if (action !== "activate" && action !== "status" && action !== "deactivate") {
      return usage();
    }
    result = sourceDependencies(root, action, stringOption(options, "config"));
  } else if (command === "dependencies") {
    const action = positional[0];
    if (action === "inspect") {
      result = inspectDependencies(root, {
        component: stringOption(options, "component"),
        configPath: stringOption(options, "config"),
      });
    } else if (action === "audit") {
      result = auditDependencies(root, stringOption(options, "config"), Boolean(options.strict));
    } else if (action === "resolve") {
      result = resolveDependencies(root, {
        execute: !options.static,
        strict: Boolean(options.strict),
      });
    } else {
      return usage();
    }
  } else if (command === "agent-capabilities") {
    const action = positional[0];
    if (action !== "validate" && action !== "catalog" && action !== "profile") {
      return usage();
    }
    if (action === "profile" && !positional[1]) {
      return usage();
    }
    const contractsRoot = stringOption(options, "contracts-root");
    result = agentCapabilitiesCommand(
      resolve(stringOption(options, "root") ?? root),
      action,
      positional[1],
      contractsRoot ? resolve(contractsRoot) : undefined,
    );
  } else if (command === "agent-evals") {
    const action = positional[0];
    if (!action) {
      return usage();
    }
    const resultsPath = stringOption(options, "results");
    result = agentEvalsCommand(resolve(stringOption(options, "root") ?? root), action, {
      caseId: stringOption(options, "case"),
      resultsPath: resultsPath ? resolve(resultsPath) : undefined,
    });
  } else if (command === "conventions") {
    const action = positional[0];
    const targetRoot = resolve(stringOption(options, "root") ?? root);
    if (action === "resolve") {
      result = resolveConventions({
        root: targetRoot,
        configPath: stringOption(options, "config"),
        conventionsRoot: stringOption(options, "conventions-root"),
        registryPath: stringOption(options, "registry"),
      });
    } else if (action === "init" || action === "add" || action === "check") {
      if (action === "add" && positional.length < 2 && !stringOption(options, "profile")) {
        return usage();
      }
      result = conventionRegistryCommand(action, positional.slice(1), {
        root: targetRoot,
        conventionsRoot: stringOption(options, "conventions-root"),
        registryPath: stringOption(options, "registry"),
        profile: stringOption(options, "profile"),
      });
    } else {
      return usage();
    }
  } else if (command === "convergence") {
    if (positional[0] !== "rules" || Object.keys(options).some((key) => key !== "json")) {
      return usage();
    }
    const action = positional[1] ?? "list";
    if (action === "list") {
      if (positional.length !== 2 && positional.length !== 1) {
        return usage();
      }
      result = convergenceRulesCommand(root, "list");
    } else if (action === "describe") {
      if (positional.length !== 3 || !positional[2]) {
        return usage();
      }
      result = convergenceRulesCommand(root, "describe", positional[2]);
    } else if (action === "set") {
      const id = positional[2];
      const mode = positional[3] as ConvergenceRuleMode | undefined;
      if (!id || !mode || positional.length !== 4 || !convergenceRuleModes.includes(mode)) {
        return usage();
      }
      result = convergenceRulesCommand(root, "set", id, mode);
    } else if (action === "enable" || action === "disable" || action === "suggest") {
      const id = positional[2];
      if (!id || positional.length !== 3) {
        return usage();
      }
      const mode: ConvergenceRuleMode = convergenceRuleModeForAction(action);
      result = convergenceRulesCommand(root, "set", id, mode);
    } else {
      return usage();
    }
  } else if (command === "normalize") {
    // Boolean flags may have swallowed a following path; give it back.
    const paths = [...positional];
    for (const flag of ["json", "staged", "changed"]) {
      if (typeof options[flag] === "string") {
        paths.push(options[flag] as string);
        options[flag] = true;
      }
    }
    const base = stringOption(options, "base");
    const modes = [paths.length > 0, Boolean(options.staged), Boolean(options.changed)];
    if (
      Object.keys(options).some((key) => !["json", "staged", "changed", "base"].includes(key)) ||
      modes.filter(Boolean).length > 1 ||
      (options.base !== undefined && (!options.changed || !base))
    ) {
      return usage();
    }
    let request: Parameters<typeof normalizeRepository>[2];
    if (paths.length) {
      request = { mode: "paths", paths };
    } else if (options.staged) {
      request = { mode: "staged" };
    } else if (options.changed) {
      request = { mode: "changed", base };
    } else {
      request = undefined;
    }
    result = normalizeRepository(root, {}, request);
  } else if (command === "converge") {
    if (positional.length > 0) {
      return usage();
    }
    const maxRoundsOption = stringOption(options, "max-rounds");
    const maxRounds = maxRoundsOption === undefined ? undefined : Number(maxRoundsOption);
    if (
      maxRounds !== undefined &&
      (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 100)
    ) {
      return usage();
    }
    const explicitVerifyTier = stringOption(options, "verify-tier");
    if (options["no-verify"] && explicitVerifyTier) {
      return usage();
    }
    result = convergeRepository(root, {
      includeBaseline: Boolean(options["include-baseline"]),
      maxRounds,
      verifyTier: options["no-verify"] ? null : explicitVerifyTier,
    });
  } else if (command === "generate") {
    const action = positional[0];
    if (!action) {
      return usage();
    }
    const inputs = generatorInputs(options);
    if (!inputs) {
      return usage();
    }
    const target = stringOption(options, "target");
    if (action === "list" || action === "describe" || action === "plan") {
      if ((action === "describe" || action === "plan") && !positional[1]) {
        return usage();
      }
      result = generatorCommand(root, action, positional[1], inputs, target);
    } else {
      result = options["dry-run"]
        ? generatorCommand(root, "plan", action, inputs, target)
        : executeGeneratorCommand(root, action, inputs, target);
    }
  } else {
    return usage();
  }
  console.log(JSON.stringify(result, null, options.json ? 0 : 2));
  return exitCode(result.status);
}

// Running this file directly (stale global links, `action.yml`) forwards to the
// router so every entrypoint exposes the full command surface.
const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  const { routerMain } = await import("./router.ts");
  process.exitCode = await routerMain();
}
