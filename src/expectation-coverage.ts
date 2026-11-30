import { existsSync } from "node:fs";
import { join } from "node:path";

import { discoverComponents, loadConfig } from "./core.ts";
import { deploymentRuntimeParitySubjects } from "./expectation-deployment-detector.ts";
import type { ExpectationDescriptor } from "./expectation-detector-types.ts";
import { productionSourceFiles, workMarkerSourceFiles } from "./expectation-gap-detectors.ts";
import { mobileAnalysisOrchestrationSubjects } from "./expectation-mobile-analysis-detector.ts";
import type { DetectorContext } from "./expectation-package-context.ts";
import { explicitCargoTargets } from "./expectation-rust-detector.ts";
import { rustTestSurfaces } from "./expectation-rust-test-detector.ts";
import { publicContractDeclarations } from "./public-contract.ts";

export type DetectorCoverageStatus = "applied" | "not-applicable" | "unsupported" | "unavailable";

export type DetectorCoverage = {
  id: string;
  version: number;
  status: DetectorCoverageStatus;
  subjects: number;
};

export type FindingsCoverage = {
  schemaVersion: 1;
  technologies: string[];
  detectors: DetectorCoverage[];
  unsupportedTechnologies: string[];
};

type CoverageTarget =
  | "repository-config"
  | "http-operations"
  | "packages"
  | "consumer-verification-packages"
  | "deployment-workflows"
  | "mobile-analysis-config"
  | "typescript-source"
  | "typescript-analysis-projects"
  | "dotnet-analysis-projects"
  | "javascript-source"
  | "script-source"
  | "package-test-files"
  | "rust-explicit-targets"
  | "rust-source-surface"
  | "production-source"
  | "work-marker-source";

const coverageTargets: Record<string, CoverageTarget> = {
  "http-route-contract-evidence": "http-operations",
  "benchmark-evidence": "packages",
  "consumer-dependency-resolution-stability": "consumer-verification-packages",
  "deployment-runtime-parity": "deployment-workflows",
  "dotnet-type-assignability": "dotnet-analysis-projects",
  "javascript-source-test": "javascript-source",
  "mobile-analysis-orchestration": "mobile-analysis-config",
  "package-aggregate-check": "packages",
  "package-cli-wiring": "packages",
  "package-test-capability": "script-source",
  "react-animation-frame-state": "script-source",
  "react-effect-mirrored-state": "script-source",
  "react-broad-context-update-risk": "script-source",
  "required-capability-available": "repository-config",
  "rust-cargo-target-path": "rust-explicit-targets",
  "rust-source-test": "rust-source-surface",
  "source-debt-marker": "production-source",
  "source-unimplemented-stub": "production-source",
  "source-work-marker": "work-marker-source",
  "test-disabled-case": "package-test-files",
  "test-focused-case": "package-test-files",
  "typescript-project-config": "typescript-source",
  "typescript-source-test": "typescript-source",
  "typescript-type-assignability": "typescript-analysis-projects",
};

function hasConsumerVerificationScript(packageInfo: DetectorContext["packages"][number]): boolean {
  return Object.entries(packageInfo.manifest.scripts ?? {}).some(
    ([name, command]) =>
      /consumer|published|package/i.test(name) &&
      typeof command === "string" &&
      command.trim().length > 0,
  );
}

function detectorSubjects(root: string, context: DetectorContext, target: CoverageTarget): number {
  switch (target) {
    case "http-operations":
      return publicContractDeclarations(root, loadConfig(root).contracts?.manifest).surfaces.filter(
        (surface) => surface.kind === "http-operation",
      ).length;
    case "repository-config":
      return existsSync(join(root, ".coding-tooling.json")) ? 1 : 0;
    case "packages":
      return context.packages.length;
    case "consumer-verification-packages":
      return context.packages.filter(hasConsumerVerificationScript).length;
    case "deployment-workflows":
      return deploymentRuntimeParitySubjects(root).length;
    case "mobile-analysis-config":
      return mobileAnalysisOrchestrationSubjects(root).length;
    case "typescript-source":
      return context.packages.reduce(
        (total, packageInfo) => total + packageInfo.sourceFiles.length,
        0,
      );
    case "typescript-analysis-projects":
      return context.analysisProvider("typescript-compiler")?.projects.length ?? 0;
    case "dotnet-analysis-projects":
      return context.analysisProvider("dotnet-roslyn")?.projects.length ?? 0;
    case "javascript-source":
      return context.packages.reduce(
        (total, packageInfo) => total + packageInfo.javaScriptSourceFiles.length,
        0,
      );
    case "script-source":
      return context.packages.reduce(
        (total, packageInfo) =>
          total + packageInfo.sourceFiles.length + packageInfo.javaScriptSourceFiles.length,
        0,
      );
    case "package-test-files":
      return context.packages.reduce(
        (total, packageInfo) => total + packageInfo.testFiles.length,
        0,
      );
    case "rust-explicit-targets":
      return explicitCargoTargets(root).length;
    case "rust-source-surface":
      return rustTestSurfaces(root).length;
    case "production-source":
      return productionSourceFiles(root).length;
    case "work-marker-source":
      return workMarkerSourceFiles(root).length;
  }
}

function semanticProviderCoverage(
  context: DetectorContext,
  providerId: string,
): { status: DetectorCoverageStatus; subjects: number } {
  const provider = context.analysisProvider(providerId);
  if (!provider) {
    return { status: "unavailable", subjects: 0 };
  }
  const subjects = provider.projects.length;
  if (provider.status === "applied") {
    return { status: "applied", subjects };
  }
  if (provider.status === "not-applicable") {
    return { status: "not-applicable", subjects: 0 };
  }
  return { status: "unavailable", subjects };
}

// A technology is unsupported when its source-level detector did not apply.
const technologySourceDetectors: Record<string, string> = {
  dotnet: "dotnet-type-assignability",
  rust: "rust-source-test",
};

function unsupportedTechnologies(
  technologies: readonly string[],
  detectors: readonly DetectorCoverage[],
): string[] {
  return technologies
    .filter((technology) => {
      const detectorId = technologySourceDetectors[technology];
      if (!detectorId) {
        return false;
      }
      return !detectors.some(
        (detector) => detector.id === detectorId && detector.status === "applied",
      );
    })
    .sort();
}

export function analyzeFindingsCoverage(
  root: string,
  context: DetectorContext,
  descriptors: readonly ExpectationDescriptor[],
): FindingsCoverage {
  const components = discoverComponents(root);
  const technologies = [
    ...new Set(components.flatMap((component) => component.technologies)),
  ].sort();
  const detectors = descriptors.map((descriptor) => {
    const target = coverageTargets[descriptor.id];
    if (!target) {
      return {
        id: descriptor.id,
        version: descriptor.version,
        status: "unavailable" as const,
        subjects: 0,
      };
    }
    if (target === "typescript-analysis-projects") {
      return {
        id: descriptor.id,
        version: descriptor.version,
        ...semanticProviderCoverage(context, "typescript-compiler"),
      };
    }
    if (target === "dotnet-analysis-projects") {
      return {
        id: descriptor.id,
        version: descriptor.version,
        ...semanticProviderCoverage(context, "dotnet-roslyn"),
      };
    }
    const subjects = detectorSubjects(root, context, target);
    return {
      id: descriptor.id,
      version: descriptor.version,
      status: subjects > 0 ? ("applied" as const) : ("not-applicable" as const),
      subjects,
    };
  });

  return {
    schemaVersion: 1,
    technologies,
    detectors,
    unsupportedTechnologies: unsupportedTechnologies(technologies, detectors),
  };
}
