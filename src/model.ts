import type { TaskKnowledge } from "./task-knowledge-declarations.ts";

export const capabilities = [
  "format:check",
  "lint",
  "typecheck",
  "build",
  "test",
  "test:unit",
  "test:integration",
  "test:integration:workflow",
  "test:e2e",
  "test:e2e:smoke",
  "test:accessibility",
  "test:visual",
  "package:check",
  "dependencies:audit",
  "benchmark",
  "benchmark:smoke",
  "profile:runtime",
  "profile:hotspots",
  "profile:memory",
  "load:smoke",
  "size:budget",
  "performance:work",
  "storybook:check",
  "web:audit",
  "template:smoke",
] as const;

export type Capability = (typeof capabilities)[number];
export type ResultStatus = "passed" | "failed" | "unavailable" | "error";
export type ResultOperation =
  | "inspect"
  | "check"
  | "affected"
  | "analyze"
  | "artifact-reuse"
  | "doctor"
  | "conformance"
  | "environment"
  | "repository-metadata"
  | "repository-contract"
  | "fleet-repository-contracts"
  | "repository-evidence"
  | "fleet"
  | "size-evidence"
  | "hotspots"
  | "ci-durations"
  | "ci-reliability"
  | "work-complexity"
  | "work-contract-bindings"
  | "performance-history"
  | "performance-acceptance"
  | "performance-applicability"
  | "fleet-performance-applicability"
  | "fleet-authority-graph"
  | "fleet-renovate"
  | "repository-hygiene"
  | "fleet-repository-hygiene"
  | "foundation"
  | "workflow-profile"
  | "bootstrap"
  | "adoption"
  | "plan"
  | "remediation-plan"
  | "run"
  | "install"
  | "contract"
  | "source-deps"
  | "dependencies"
  | "agent-capabilities"
  | "agent-evals"
  | "agent-summary"
  | "agent-task-packet"
  | "agent-verification"
  | "agent-handoff"
  | "next-slice"
  | "pr-integration-receipt"
  | "conventions"
  | "conventions-init"
  | "conventions-add"
  | "conventions-check"
  | "conventions-diff"
  | "conventions-update"
  | "converge"
  | "convergence-rules"
  | "normalize"
  | "generate"
  | "pr"
  | "pr-reconciliation";

export type Diagnostic = {
  code?: string;
  message: string;
  path?: string;
};

export type ResultEnvelope<T extends Record<string, unknown>> = {
  schemaVersion: 1;
  operation: ResultOperation;
  status: ResultStatus;
  durationMs: number;
  data: T;
  diagnostics: Diagnostic[];
};

export type Component = {
  name: string;
  path: string;
  kind: "package" | "python" | "rust" | "dotnet" | "repository";
  technologies: string[];
  capabilities: Partial<Record<Capability, string[]>>;
};

export type ToolingConfig = {
  schemaVersion: 1;
  profile?: string;
  tiers?: Record<string, Capability[]>;
  requiredCapabilities?: Capability[];
  optionalCapabilities?: Capability[];
  capabilityCommands?: Record<string, Partial<Record<Capability, string[]>>>;
  conventionRefs?: string[];
  taskKnowledge?: TaskKnowledge;
  convergence?: {
    rules?: Record<string, "disabled" | "suggest" | "apply">;
  };
  contracts?: {
    enforcement?: "observe" | "protect-new" | "strict";
    manifest?: string;
  };
};

export type PlannedCheck = {
  capability: Capability;
  component: string;
  /** Every owning component when identical invocations were coalesced; absent for a single owner. */
  components?: string[];
  path: string;
  command: string[];
};

export const defaultTiers: Record<string, Capability[]> = {
  fast: ["format:check", "lint", "typecheck", "test:unit", "build"],
  integration: ["test:integration"],
  workflow: ["test:integration:workflow"],
  e2e: ["test:e2e"],
  full: [
    "format:check",
    "lint",
    "typecheck",
    "test:unit",
    "test:integration",
    "test:integration:workflow",
    "test:e2e",
    "build",
  ],
};
