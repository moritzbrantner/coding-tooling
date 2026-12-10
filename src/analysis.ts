import { performance } from "node:perf_hooks";

import { dotNetRoslynAnalysisProvider } from "./analysis-dotnet.ts";
import { mobileAnalysisProvider } from "./analysis-mobile.ts";
import type {
  AnalysisAction,
  AnalysisDiagnostic,
  AnalysisProvider,
  AnalysisProviderResult,
} from "./analysis-model.ts";
import { typeScriptAnalysisProvider } from "./analysis-typescript.ts";
import type { ResultEnvelope, ResultStatus } from "./model.ts";

export type AnalysisData = {
  providers: AnalysisProviderResult[];
  diagnostics: AnalysisDiagnostic[];
  actions: AnalysisAction[];
};

export const analysisProviders: readonly AnalysisProvider[] = [
  dotNetRoslynAnalysisProvider,
  mobileAnalysisProvider,
  typeScriptAnalysisProvider,
];

function failedProvider(provider: AnalysisProvider, error: unknown): AnalysisProviderResult {
  return {
    id: provider.id,
    displayName: provider.id,
    status: "failed",
    capabilities: [],
    projects: [],
    diagnostics: [],
    actions: [],
    reason: error instanceof Error ? error.message : String(error),
  };
}

export function analyzeProvider(root: string, id: string): AnalysisProviderResult | undefined {
  const provider = analysisProviders.find((candidate) => candidate.id === id);
  if (!provider) {
    return undefined;
  }
  try {
    return provider.analyze(root);
  } catch (error) {
    return failedProvider(provider, error);
  }
}

export function analyzeRepository(root: string): ResultEnvelope<AnalysisData> {
  const started = performance.now();
  const results = analysisProviders.map((provider) => analyzeProvider(root, provider.id)!);
  const diagnostics = results
    .flatMap((provider) => provider.diagnostics)
    .sort((left, right) => {
      const leftLocation = left.location;
      const rightLocation = right.location;
      return (
        left.provider.localeCompare(right.provider) ||
        (leftLocation?.path ?? "").localeCompare(rightLocation?.path ?? "") ||
        (leftLocation?.startLine ?? 0) - (rightLocation?.startLine ?? 0) ||
        left.code.localeCompare(right.code) ||
        left.message.localeCompare(right.message)
      );
    });
  const actions = results
    .flatMap((provider) => provider.actions)
    .sort((left, right) => left.id.localeCompare(right.id));
  const providerFailures = results.filter((provider) => provider.status === "failed");
  const providerUnavailable = results.filter((provider) => provider.status === "unavailable");
  const appliedProviders = results.filter((provider) => provider.status === "applied");
  let status: ResultStatus;
  if (providerFailures.length > 0) {
    status = "error";
  } else if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    status = "failed";
  } else if (providerUnavailable.length > 0 && appliedProviders.length === 0) {
    status = "unavailable";
  } else {
    status = "passed";
  }

  return {
    schemaVersion: 1,
    operation: "analyze",
    status,
    durationMs: Math.round(performance.now() - started),
    data: { providers: results, diagnostics, actions },
    diagnostics: [
      ...providerFailures.map((provider) => ({
        code: "analysis-provider-failed",
        message: `${provider.id}: ${provider.reason ?? "analysis provider failed"}`,
      })),
      ...providerUnavailable.map((provider) => ({
        code: "analysis-provider-unavailable",
        message: `${provider.id}: ${provider.reason ?? "analysis provider unavailable"}`,
      })),
    ],
  };
}
