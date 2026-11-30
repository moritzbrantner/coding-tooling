import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

import type { FindingScaffold } from "./expectation-model.ts";
import {
  type PackageInfo,
  type DetectorContext,
  normalizePath,
} from "./expectation-package-context.ts";
import type { RawFinding } from "./expectation-detector-types.ts";
import { relativePosix } from "./shared.ts";

const typeScriptSourceExtensions = [".ts", ".tsx", ".mts", ".cts"];
const javaScriptSourceExtensions = [".js", ".jsx", ".mjs", ".cjs"];
const emittedJavaScriptExtensions = new Map([
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx", ".ts"]],
  [".mjs", [".mts", ".ts"]],
  [".cjs", [".cts", ".ts"]],
]);

type SourceKind = "typescript" | "javascript";

function testIdentity(path: string, packageInfo: PackageInfo): string | undefined {
  const local = normalizePath(relative(packageInfo.directory, path));
  let withoutRoot: string;
  if (local.startsWith("tests/")) {
    withoutRoot = local.slice(6);
  } else {
    withoutRoot = local.startsWith("src/") ? local.slice(4) : local;
  }
  const match = /^(.*)\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.exec(withoutRoot);
  return match?.[1];
}

function sourceIdentity(source: string, packageInfo: PackageInfo): string {
  const local = normalizePath(relative(packageInfo.directory, source));
  const withoutRoot = local.startsWith("src/") ? local.slice(4) : local;
  const extension = extname(withoutRoot);
  return withoutRoot.slice(0, -extension.length);
}

function moduleSpecifiers(content: string): string[] {
  const result: string[] = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) {
        result.push(match[1]);
      }
    }
  }
  return result;
}

function sourceCandidates(
  importer: string,
  specifier: string,
  sourceExtensions: readonly string[],
  emittedAliases?: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!specifier.startsWith(".")) {
    return [];
  }
  const base = resolve(dirname(importer), specifier);
  const extension = extname(base);
  if (sourceExtensions.includes(extension)) {
    return [base];
  }

  const emittedCandidates = emittedAliases?.get(extension);
  if (emittedCandidates) {
    const withoutExtension = base.slice(0, -extension.length);
    return emittedCandidates.map((candidate) => `${withoutExtension}${candidate}`);
  }

  if (extension) {
    return [];
  }
  return [
    ...sourceExtensions.map((candidate) => `${base}${candidate}`),
    ...sourceExtensions.map((candidate) => join(base, `index${candidate}`)),
  ];
}

const playwrightConfigNames = ["ts", "mts", "cts", "js", "mjs", "cjs"].map(
  (extension) => `playwright.config.${extension}`,
);

/**
 * Scripts a Playwright `webServer.command` runs (e.g. `bun scripts/build-pages.ts && ...`). Specs
 * exercise what those scripts build, so the scripts are test roots alongside the spec files.
 */
function playwrightServerScripts(packageInfo: PackageInfo): string[] {
  if (!packageInfo.testFiles.some((path) => /\.spec\.[cm]?[jt]sx?$/.test(path))) {
    return [];
  }
  const scripts: string[] = [];
  for (const name of playwrightConfigNames) {
    let content: string;
    try {
      content = readFileSync(join(packageInfo.directory, name), "utf8");
    } catch {
      continue;
    }
    for (const command of content.matchAll(/\bcommand\s*:\s*(["'`])((?:(?!\1).)*)\1/g)) {
      for (const script of command[2]!.matchAll(
        /(?:^|[\s;&|])(?:bun|node|tsx|deno\s+run)\s+(?:run\s+)?(?:-\S+\s+)*([\w./-]+\.[cm]?[jt]sx?)\b/g,
      )) {
        scripts.push(resolve(packageInfo.directory, script[1]!));
      }
    }
  }
  return scripts;
}

/**
 * Package-relative source paths a build script names as literals, such as Bun.build entrypoints
 * written `"src/app.ts"` or `path.join(root, "src", "app.ts")`.
 */
function sourcePathLiterals(content: string, packageInfo: PackageInfo): string[] {
  const paths: string[] = [];
  for (const match of content.matchAll(/["'`](\.?\/?src\/[\w./-]+\.[cm]?[jt]sx?)["'`]/g)) {
    paths.push(resolve(packageInfo.directory, match[1]!));
  }
  for (const match of content.matchAll(/\bjoin\(\s*[\w.]+((?:\s*,\s*["'][\w.-]+["'])+)\s*\)/g)) {
    const segments = [...match[1]!.matchAll(/["']([\w.-]+)["']/g)].map((value) => value[1]!);
    if (segments[0] === "src") {
      paths.push(resolve(packageInfo.directory, ...segments));
    }
  }
  return paths;
}

function reachableSources(
  packageInfo: PackageInfo,
  sourceFiles: readonly string[],
  sourceExtensions: readonly string[],
  emittedAliases?: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const sources = new Set(sourceFiles.map((path) => resolve(path)));
  const reachable = new Set<string>();
  const serverScripts = new Set(playwrightServerScripts(packageInfo));
  const queued = new Set<string>([
    ...packageInfo.testFiles.map((path) => resolve(path)),
    ...serverScripts,
  ]);
  const queue = [...queued];

  while (queue.length > 0) {
    const importer = queue.shift()!;
    let content: string;
    try {
      content = readFileSync(importer, "utf8");
    } catch {
      continue;
    }
    const candidates = moduleSpecifiers(content).map((specifier) =>
      sourceCandidates(importer, specifier, sourceExtensions, emittedAliases),
    );
    if (serverScripts.has(importer)) {
      for (const path of sourcePathLiterals(content, packageInfo)) {
        candidates.push([path]);
      }
    }
    for (const options of candidates) {
      const target = options.find((candidate) => sources.has(resolve(candidate)));
      if (!target) {
        continue;
      }
      const resolvedTarget = resolve(target);
      if (reachable.has(resolvedTarget)) {
        continue;
      }
      reachable.add(resolvedTarget);
      if (!queued.has(resolvedTarget)) {
        queued.add(resolvedTarget);
        queue.push(resolvedTarget);
      }
    }
  }

  return reachable;
}

function matchingTest(
  source: string,
  packageInfo: PackageInfo,
  testReachability: ReadonlySet<string>,
): string | undefined {
  const identity = sourceIdentity(source, packageInfo);
  const matching = packageInfo.testFiles.find((testFile) => {
    const test = testIdentity(testFile, packageInfo);
    return test === identity || test?.startsWith(`${identity}-`) === true;
  });
  if (matching) {
    return matching;
  }
  return testReachability.has(resolve(source)) ? "<reachable-from-test>" : undefined;
}

function plannedTestExtension(sourceKind: SourceKind, extension: string): string {
  if (sourceKind === "typescript") {
    return extension === ".tsx" ? ".tsx" : ".ts";
  }
  return extension === ".jsx" || extension === ".mjs" || extension === ".cjs" ? extension : ".js";
}

function plannedTestPath(
  root: string,
  source: string,
  packageInfo: PackageInfo,
  sourceKind: SourceKind,
): string {
  const local = normalizePath(relative(packageInfo.directory, source));
  const withoutSourceRoot = local.startsWith("src/") ? local.slice(4) : local;
  const extension = extname(withoutSourceRoot);
  const stem = withoutSourceRoot.slice(0, -extension.length);
  const testExtension = plannedTestExtension(sourceKind, extension);
  return relativePosix(root, join(packageInfo.directory, "tests", `${stem}.test${testExtension}`));
}

function selectedTestScript(
  packageInfo: PackageInfo,
): { name: string; command: string } | undefined {
  const scripts = packageInfo.manifest.scripts ?? {};
  for (const name of ["test:unit", "test"]) {
    const command = scripts[name];
    if (typeof command === "string" && command.trim()) {
      return { name, command };
    }
  }
  return undefined;
}

function usesBunTestRunner(packageInfo: PackageInfo): boolean {
  const test = selectedTestScript(packageInfo);
  return test !== undefined && /(?:^|[;&|]\s*|\s)bun\s+test(?:\s|$)/.test(test.command.trim());
}

function verificationForTest(packageInfo: PackageInfo, root: string, target: string): string[][] {
  const test = selectedTestScript(packageInfo);
  if (!test) {
    return [];
  }
  const localTarget = normalizePath(relative(packageInfo.directory, join(root, target)));
  if (usesBunTestRunner(packageInfo)) {
    return [["bun", "test", localTarget]];
  }
  return packageInfo.usesBun
    ? [["bun", "run", test.name, "--", localTarget]]
    : [["npm", "run", test.name, "--", localTarget]];
}

function testWorkMarkerKey(sourceLabel: string): string {
  const digest = createHash("sha256").update(sourceLabel).digest("hex").slice(0, 12);
  return `test-${digest}`;
}

function testScaffold(
  source: string,
  target: string,
  packageInfo: PackageInfo,
): FindingScaffold | undefined {
  if (!usesBunTestRunner(packageInfo)) {
    return undefined;
  }
  const sourceLabel = normalizePath(relative(packageInfo.directory, source));
  const workMarker = testWorkMarkerKey(sourceLabel);
  return {
    kind: "create-file",
    path: target,
    content: `import { describe, test } from "bun:test";

describe(${JSON.stringify(sourceLabel)}, () => {
  // TODO: [coding-tooling:${workMarker}] Replace this scaffold with meaningful deterministic assertions for ${sourceLabel}.
  test.todo("add deterministic coverage");
});
`,
  };
}

function missingSourceTestFindings(
  root: string,
  packageInfo: PackageInfo,
  sourceFiles: readonly string[],
  sourceExtensions: readonly string[],
  sourceKind: SourceKind,
  emittedAliases?: ReadonlyMap<string, readonly string[]>,
): RawFinding[] {
  if (!selectedTestScript(packageInfo)) {
    return [];
  }
  const testReachability = reachableSources(
    packageInfo,
    sourceFiles,
    sourceExtensions,
    emittedAliases,
  );
  const findings: RawFinding[] = [];
  for (const source of sourceFiles) {
    if (matchingTest(source, packageInfo, testReachability)) {
      continue;
    }
    const sourcePath = relativePosix(root, source);
    const target = plannedTestPath(root, source, packageInfo, sourceKind);
    findings.push({
      subject: {
        kind: "file",
        key: sourcePath,
        path: sourcePath,
        description: `${sourceKind === "typescript" ? "TypeScript" : "JavaScript"} source ${sourcePath}`,
      },
      requirement: {
        kind: "test",
        key: target,
        description: "deterministic structural test reachability",
        expectedArtifact: target,
      },
      message: `${sourcePath} is not deterministically reachable from a test`,
      evidence: [{ kind: "file", path: sourcePath, detail: "production source file exists" }],
      relatedFiles: [sourcePath],
      verification: verificationForTest(packageInfo, root, target),
      scaffold: sourceKind === "typescript" ? testScaffold(source, target, packageInfo) : undefined,
    });
  }
  return findings;
}

export function missingTestFindings({ root, packages }: DetectorContext): RawFinding[] {
  return packages.flatMap((packageInfo) =>
    missingSourceTestFindings(
      root,
      packageInfo,
      packageInfo.sourceFiles,
      typeScriptSourceExtensions,
      "typescript",
      emittedJavaScriptExtensions,
    ),
  );
}

export function missingJavaScriptTestFindings({ root, packages }: DetectorContext): RawFinding[] {
  return packages.flatMap((packageInfo) =>
    missingSourceTestFindings(
      root,
      packageInfo,
      packageInfo.javaScriptSourceFiles,
      javaScriptSourceExtensions,
      "javascript",
    ),
  );
}
