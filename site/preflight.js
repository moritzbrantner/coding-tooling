import { analyzeReactUpdateBoundaries } from "../src/react-update-boundaries.ts";
import {
  canonicalPackageCapabilityOutcomes,
  createPackageEvidence,
  packageCommandManager,
  packageSemantics,
  packageToolchainOutcome,
  remoteValidationOutcome,
  structuralTestOutcome,
} from "./evidence-model.js";
import { resolveWorkspacePackages, workspaceToolchainConflict } from "./workspace-toolchain.js";
import { collectGithubProjectManifestEvidence } from "./project-evidence.js";
import {
  collectGithubProjectToolchainEvidence,
  projectToolchainOutcome,
} from "./project-toolchain.js";

const CONTEXT_FILES = new Set([
  ".coding-tooling.json",
  ".node-version",
  "rust-toolchain.toml",
  "rust-toolchain",
  "global.json",
]);
const IGNORED_ANALYSIS_SEGMENTS = new Set([
  ".git",
  ".next",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "fixtures",
  "generated",
  "node_modules",
  "target",
  "vendor",
]);

export function parseRepositoryReference(value) {
  const input = value.trim();
  const short = input.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (short) {
    return { owner: short[1], name: short[2] };
  }

  try {
    const url = new URL(input);
    if (!["github.com", "www.github.com"].includes(url.hostname)) {
      return null;
    }
    const [owner, rawName] = url.pathname.split("/").filter(Boolean);
    if (!owner || !rawName) {
      return null;
    }
    return { owner, name: rawName.replace(/\.git$/, "") };
  } catch {
    return null;
  }
}

export function selectedWorkflowFiles(tree, limit = 8) {
  return tree
    .filter(
      (entry) =>
        entry.type === "blob" &&
        /^\.github\/workflows\/.+\.ya?ml$/i.test(entry.path) &&
        !isIgnoredAnalysisPath(entry.path),
    )
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .slice(0, limit);
}

export function selectedReactSourceFiles(tree, limit = 128) {
  return tree
    .filter(
      (entry) =>
        entry.type === "blob" &&
        /\.(?:[cm]?[jt]sx?)$/.test(entry.path) &&
        isProductionSource(entry.path) &&
        !entry.path.endsWith(".d.ts") &&
        !/\.(?:test|spec|stories|story|fixture|fixtures)\.[^.]+$/.test(entry.path) &&
        !/\/src\/(?:test|tests|testing|__tests__)\//.test(`/${entry.path}`),
    )
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .slice(0, limit);
}

export function selectedRustSourceFiles(tree, limit = 128) {
  return tree
    .filter(
      (entry) =>
        entry.type === "blob" &&
        entry.path.toLowerCase().endsWith(".rs") &&
        isProductionSource(entry.path),
    )
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .slice(0, limit);
}

export function selectedRemoteFiles(tree, limit = 24) {
  return tree
    .filter(
      (entry) =>
        entry.type === "blob" &&
        !isIgnoredAnalysisPath(entry.path) &&
        (basename(entry.path) === "package.json" ||
          basename(entry.path) === "Cargo.toml" ||
          basename(entry.path) === ".node-version" ||
          ["rust-toolchain.toml", "rust-toolchain", "global.json"].includes(basename(entry.path)) ||
          CONTEXT_FILES.has(entry.path)),
    )
    .toSorted(
      (left, right) =>
        priority(left.path) - priority(right.path) || left.path.localeCompare(right.path),
    )
    .slice(0, limit);
}

export function analyzeSnapshot(snapshot, now = new Date()) {
  const paths = new Set(
    snapshot.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path),
  );
  const config = parseJson(snapshot.files[".coding-tooling.json"]);
  const components = applyConfiguredCapabilities(discoverComponents(snapshot, paths), config);
  const technologies = [
    ...new Set(components.flatMap((component) => component.technologies)),
  ].toSorted();
  const validationEvidence = validationEvidenceFor(snapshot, paths, components);
  const findings = findingsFor(snapshot, paths, components, validationEvidence);
  const incomplete =
    snapshot.treeTruncated ||
    snapshot.revisionUnavailable ||
    snapshot.manifestFetchTruncated ||
    snapshot.unreadablePaths.length > 0 ||
    Boolean(snapshot.reactSourceFetchTruncated) ||
    (snapshot.unreadableReactSourcePaths?.length ?? 0) > 0 ||
    components.some(
      (component) =>
        component.testEvidence.status === "incomplete" ||
        (component.kind !== "package" && component.toolchain?.status === "incomplete") ||
        component.evidence?.facts.manifest.status === "incomplete" ||
        component.projectEvidence?.facts.manifests.status === "incomplete",
    ) ||
    validationEvidence.status === "incomplete";
  const highPriorityFindingCount = findings.filter((finding) => finding.severity === "high").length;
  let summaryStatus;
  if (incomplete) {
    summaryStatus = "incomplete";
  } else if (highPriorityFindingCount) {
    summaryStatus = "needs-attention";
  } else {
    summaryStatus = "ready";
  }

  return {
    schemaVersion: 1,
    operation: "remote-preflight",
    generatedAt: now.toISOString(),
    source: {
      provider: "github",
      repository: snapshot.repository.fullName,
      defaultBranch: snapshot.repository.defaultBranch,
      requestedRef: snapshot.repository.requestedRef ?? null,
      resolvedSha: snapshot.repository.revision ?? null,
      treeTruncated: snapshot.treeTruncated,
      revisionUnavailable: Boolean(snapshot.revisionUnavailable),
      manifestFetchTruncated: snapshot.manifestFetchTruncated,
      manifestAcquisition: snapshot.manifestAcquisition ?? null,
      rustSourceFetchTruncated: Boolean(snapshot.rustSourceFetchTruncated),
      rustSourceAcquisition: snapshot.rustSourceAcquisition ?? null,
      reactSourceFetchTruncated: Boolean(snapshot.reactSourceFetchTruncated),
      reactSourceAcquisition: snapshot.reactSourceAcquisition ?? null,
      unreadableReactSourcePaths: snapshot.unreadableReactSourcePaths ?? [],
      workflowFetchTruncated: Boolean(snapshot.workflowFetchTruncated),
      reusableWorkflowAcquisition: snapshot.reusableWorkflowAcquisition ?? null,
      unreadablePaths: snapshot.unreadablePaths,
      unreadableRustSourcePaths: snapshot.unreadableRustSourcePaths ?? [],
      analyzedFiles: Object.keys(snapshot.files).length,
    },
    repository: snapshot.repository,
    summary: {
      status: summaryStatus,
      componentCount: components.length,
      technologyCount: technologies.length,
      findingCount: findings.length,
      highPriorityFindingCount,
    },
    technologies,
    components,
    validationEvidence,
    findings,
    limitations: [
      "Remote preflight reads GitHub metadata, a recursive tree, bounded text manifests, React source candidates and Rust sources, and exact-ref public reusable workflows; it does not clone or execute repository code.",
      "Findings are structural evidence, not claims about behavioral correctness, security, coverage, or runtime performance.",
      "Run coding-tooling locally for authoritative conformance, findings, environment verification, and validation execution.",
    ],
    agentHandoff: {
      purpose:
        "Continue from remote structural evidence to authoritative local deterministic analysis.",
      localCommands: [
        `git clone https://github.com/${snapshot.repository.fullName}.git`,
        `cd ${snapshot.repository.name}`,
        "coding-tooling inspect --json",
        "coding-tooling bootstrap plan --json",
        "coding-tooling conformance --json",
        "coding-tooling findings --json",
        "coding-tooling plan --tier fast --json",
      ],
    },
  };
}

function discoverComponents(snapshot, paths) {
  const components = [];
  for (const entry of snapshot.tree.filter(
    (candidate) =>
      candidate.type === "blob" &&
      basename(candidate.path) === "package.json" &&
      !isIgnoredAnalysisPath(candidate.path),
  )) {
    const parsed = entry.mode === "120000" ? null : parseJson(snapshot.files[entry.path]);
    const manifestComplete =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    const manifest = manifestComplete ? parsed : {};
    const directory = dirname(entry.path);
    const path = directory || ".";
    const name = manifest.name ?? (path === "." ? snapshot.repository.name : basename(directory));
    const nodeVersionPath = joinPath(directory, ".node-version");
    const evidence = createPackageEvidence({
      collector: "github",
      name,
      path,
      manifestPath: entry.path,
      manifestComplete,
      packageManager: manifest.packageManager,
      nodeVersion: snapshot.files[nodeVersionPath],
      nodeVersionPath,
      scripts: manifest.scripts,
      dependencies: manifest.dependencies,
      devDependencies: manifest.devDependencies,
      hasTsconfig: paths.has(joinPath(directory, "tsconfig.json")),
      tsconfigPath: joinPath(directory, "tsconfig.json"),
      lockfiles: ["bun.lock", "bun.lockb", "package-lock.json"].filter((lockfile) =>
        paths.has(joinPath(directory, lockfile)),
      ),
    });
    const semantics = packageSemantics(evidence);
    const manager = packageCommandManager(evidence);
    const toolchain = packageToolchainOutcome(evidence);
    const capabilities = manager
      ? Object.fromEntries(
          Object.entries(semantics.declaredCapabilities).map(([capability, script]) => [
            capability,
            manager === "bun" ? ["bun", "run", script] : ["npm", "run", script],
          ]),
        )
      : {};
    components.push({
      name,
      path,
      kind: "package",
      technologies: semantics.technologies,
      declaredCapabilities: semantics.declaredCapabilities,
      capabilities,
      toolchain,
      evidence,
    });
  }

  for (const entry of snapshot.tree.filter(
    (candidate) =>
      candidate.type === "blob" &&
      basename(candidate.path) === "Cargo.toml" &&
      !isIgnoredAnalysisPath(candidate.path),
  )) {
    const directory = dirname(entry.path);
    const workspaceRoot =
      directory === "" && /^\s*\[workspace\]\s*$/m.test(snapshot.files[entry.path] ?? "");
    components.push({
      name: directory ? basename(directory) : snapshot.repository.name,
      path: directory || ".",
      kind: "rust",
      technologies: ["rust"],
      capabilities: workspaceRoot
        ? {
            "format:check": ["cargo", "fmt", "--all", "--", "--check"],
            lint: [
              "cargo",
              "clippy",
              "--workspace",
              "--all-targets",
              "--all-features",
              "--",
              "-D",
              "warnings",
            ],
            build: ["cargo", "build", "--workspace", "--all-features"],
            "test:unit": ["cargo", "test", "--workspace", "--all-features"],
          }
        : {
            "format:check": ["cargo", "fmt", "--check"],
            lint: ["cargo", "clippy", "--all-targets", "--all-features", "--", "-D", "warnings"],
            build: ["cargo", "build", "--locked"],
            "test:unit": ["cargo", "test", "--locked", "--lib"],
          },
    });
  }

  for (const entry of snapshot.tree.filter(
    (candidate) =>
      candidate.type === "blob" &&
      /\.(sln|csproj)$/.test(candidate.path) &&
      !isIgnoredAnalysisPath(candidate.path),
  )) {
    const directory = dirname(entry.path);
    const path = directory || ".";
    if (components.some((component) => component.kind === "dotnet" && component.path === path)) {
      continue;
    }
    components.push({
      name: directory ? basename(directory) : snapshot.repository.name,
      path,
      kind: "dotnet",
      technologies: ["dotnet"],
      capabilities: {
        "format:check": ["dotnet", "format", basename(entry.path), "--verify-no-changes"],
        build: ["dotnet", "build", basename(entry.path), "--no-restore"],
        "test:unit": ["dotnet", "test", basename(entry.path), "--no-build"],
      },
    });
  }

  const resolvedComponents = resolveWorkspacePackages(
    components,
    parseJson(snapshot.files["package.json"]),
  );
  const evidenceComplete = !(
    snapshot.treeTruncated ||
    snapshot.manifestFetchTruncated ||
    snapshot.unreadablePaths.length > 0
  );
  const projectEvidence = collectGithubProjectManifestEvidence(snapshot, resolvedComponents);
  const toolchainEvidence = collectGithubProjectToolchainEvidence(snapshot, resolvedComponents);
  for (const component of resolvedComponents) {
    if (component.kind === "rust" || component.kind === "dotnet") {
      component.projectEvidence = projectEvidence.find(
        (evidence) =>
          evidence.component.path === component.path && evidence.component.kind === component.kind,
      );
      component.toolchainEvidence = toolchainEvidence.find(
        (evidence) =>
          evidence.component.path === component.path && evidence.component.kind === component.kind,
      );
      component.toolchain = projectToolchainOutcome(component.toolchainEvidence);
    }
    const productionPaths = componentOwnedPaths(
      paths,
      resolvedComponents,
      component,
      isProductionSource,
    );
    const inspectedSourcePaths =
      component.kind === "rust"
        ? productionPaths.filter((path) => typeof snapshot.files[path] === "string")
        : [];
    const inlineTestPaths =
      component.kind === "rust"
        ? inspectedSourcePaths.filter((path) => rustInlineTestEvidencePresent(snapshot.files[path]))
        : [];
    component.testEvidence = structuralTestOutcome({
      kind: component.kind,
      complete: evidenceComplete,
      productionPaths,
      testPaths: componentOwnedPaths(paths, resolvedComponents, component, isTestPath),
      inlineTestPaths,
      inspectedSourcePaths,
      sourceContentComplete:
        component.kind !== "rust" || inspectedSourcePaths.length === productionPaths.length,
    });
  }

  return resolvedComponents.toSorted(
    (left, right) => left.path.localeCompare(right.path) || left.name.localeCompare(right.name),
  );
}

function applyConfiguredCapabilities(components, config) {
  if (config?.schemaVersion !== 1) {
    return components;
  }
  return components.map((component) => {
    const configured = configuredCapabilities(config, component);
    if (Object.keys(configured).length === 0) {
      return component;
    }
    return {
      ...component,
      configuredCapabilities: configured,
      capabilities: { ...component.capabilities, ...configured },
    };
  });
}

function configuredCapabilities(config, component) {
  const capabilityCommands = record(config?.capabilityCommands);
  const byName = record(capabilityCommands[component.name]);
  const byPath = record(capabilityCommands[component.path]);
  return Object.fromEntries(
    Object.entries({ ...byName, ...byPath }).filter(([, command]) => validCommand(command)),
  );
}

function validCommand(command) {
  return (
    Array.isArray(command) &&
    command.length > 0 &&
    command.every((part) => typeof part === "string" && part.length > 0)
  );
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const PAGES_DEPLOYMENT_PATTERN =
  /(?:actions\/upload-pages-artifact|actions\/deploy-pages|deploy-pages\.ya?ml|pages:\s*write)/i;
const ARTIFACT_PRODUCER_PATTERN =
  /(?:actions\/upload-pages-artifact|build-artifact\.ya?ml|artifact_paths\s*:)/i;
const EXACT_ARTIFACT_CONSUMER_PATTERN =
  /(?:prebuilt_artifact_(?:run_id|name|digest|source_sha|key|identity_digest|destination)|actions\/download-artifact)/i;
const DEPLOYMENT_JOB_PATTERN = /(?:actions\/deploy-pages|deploy-pages\.ya?ml)/i;
const RUNTIME_VERIFICATION_PATTERN =
  /(?:playwright|e2e_command|test:e2e|browser(?:[-:_ ]?smoke)?|vite\s+preview|next\s+start)/i;
const BUILD_INVOCATION_PATTERN =
  /(?:\b(?:vite|next|nuxt|astro|vitepress|react-scripts|webpack)\b[^\n]*\bbuild\b|\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?build(?::[A-Za-z0-9:_-]+)?\b)/i;
const PRODUCTION_ENVIRONMENT_PATTERN =
  /\b((?:VITE|NEXT_PUBLIC|NUXT_PUBLIC|PUBLIC|REACT_APP)_[A-Z0-9_]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s\\]+)/g;
const PUBLIC_ENVIRONMENT_KEY_PATTERN =
  /\b((?:VITE|NEXT_PUBLIC|NUXT_PUBLIC|PUBLIC|REACT_APP)_[A-Z0-9_]+)\s*:/g;
const BASE_PATH_PATTERN = /(?:^|\s)--base(?:\s+|=)(?:"[^"]+"|'[^']+'|[^\s\\]+)/g;

function indentation(line) {
  return line.match(/^\s*/)[0].length;
}

function workflowJobs(source) {
  const lines = source.split(/\r?\n/);
  const jobsIndex = lines.findIndex((line) => /^\s*jobs:\s*(?:#.*)?$/.test(line));
  if (jobsIndex < 0) {
    return [];
  }
  const jobsIndent = indentation(lines[jobsIndex]);
  const starts = [];
  for (let index = jobsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      continue;
    }
    if (indentation(line) <= jobsIndent) {
      break;
    }
    const match = line.match(/^(\s*)([A-Za-z0-9_.-]+):\s*(?:#.*)?$/);
    if (!match) {
      continue;
    }
    if (starts.length === 0 || match[1].length === starts[0].indent) {
      starts.push({ index, indent: match[1].length, key: match[2] });
    }
  }
  return starts.map((entry, position) => {
    const end = starts[position + 1]?.index ?? lines.length;
    const jobSource = lines.slice(entry.index, end).join("\n");
    const inlineNeeds = jobSource.match(/^\s*needs:\s*\[([^\]]+)\]/m)?.[1];
    const scalarNeeds = jobSource.match(/^\s*needs:\s*([A-Za-z0-9_.-]+)\s*$/m)?.[1];
    let needValues;
    if (inlineNeeds) {
      needValues = inlineNeeds.split(",").map((value) => value.trim().replace(/^['"]|['"]$/g, ""));
    } else if (scalarNeeds) {
      needValues = [scalarNeeds];
    } else {
      needValues = [...jobSource.matchAll(/^\s*-\s+([A-Za-z0-9_.-]+)\s*$/gm)].map(
        (match) => match[1],
      );
    }
    const needs = new Set(needValues);
    return { key: entry.key, source: jobSource, needs };
  });
}

function workflowEnvKeys(source) {
  const prefix = source.split(/^jobs:\s*$/m)[0] ?? "";
  return [...prefix.matchAll(PUBLIC_ENVIRONMENT_KEY_PATTERN)].map((match) => match[1]);
}

function runtimeSignals(job, inheritedEnvKeys) {
  if (!BUILD_INVOCATION_PATTERN.test(job.source)) {
    return [];
  }
  const signals = new Set(inheritedEnvKeys.map((key) => `production environment ${key}`));
  for (const match of job.source.matchAll(PRODUCTION_ENVIRONMENT_PATTERN)) {
    if (match[1]) {
      signals.add(`production environment ${match[1]}`);
    }
  }
  for (const match of job.source.matchAll(PUBLIC_ENVIRONMENT_KEY_PATTERN)) {
    if (match[1]) {
      signals.add(`production environment ${match[1]}`);
    }
  }
  for (const match of job.source.matchAll(BASE_PATH_PATTERN)) {
    signals.add(`production ${match[0].trim()}`);
  }
  return [...signals].toSorted();
}

function producerJobs(source) {
  const inherited = workflowEnvKeys(source);
  return workflowJobs(source).flatMap((job) => {
    if (!ARTIFACT_PRODUCER_PATTERN.test(job.source)) {
      return [];
    }
    const signals = runtimeSignals(job, inherited);
    return signals.length > 0 ? [{ job, signals }] : [];
  });
}

function referencesProducer(source, producerKey) {
  return source.includes(`needs.${producerKey}.outputs.`);
}

function consumesProducer(job, producerKey) {
  return (
    job.needs.has(producerKey) &&
    EXACT_ARTIFACT_CONSUMER_PATTERN.test(job.source) &&
    referencesProducer(job.source, producerKey)
  );
}

function hasExactArtifactRuntimeVerification(source) {
  const jobs = workflowJobs(source);
  return producerJobs(source).some(({ job: producer }) => {
    const verifiers = jobs.filter(
      (job) =>
        job.key !== producer.key &&
        RUNTIME_VERIFICATION_PATTERN.test(job.source) &&
        consumesProducer(job, producer.key),
    );
    return verifiers.some((verifier) =>
      jobs.some(
        (deploy) =>
          deploy.key !== producer.key &&
          deploy.key !== verifier.key &&
          DEPLOYMENT_JOB_PATTERN.test(deploy.source) &&
          deploy.needs.has(verifier.key) &&
          consumesProducer(deploy, producer.key),
      ),
    );
  });
}

function deploymentRuntimeParityGaps(snapshot) {
  return Object.entries(snapshot.files)
    .filter(([filePath]) => /^\.github\/workflows\/.+\.ya?ml$/i.test(filePath))
    .flatMap(([filePath, source]) => {
      if (typeof source !== "string" || !PAGES_DEPLOYMENT_PATTERN.test(source)) {
        return [];
      }
      const signals = [
        ...new Set(producerJobs(source).flatMap((entry) => entry.signals)),
      ].toSorted();
      if (signals.length === 0 || hasExactArtifactRuntimeVerification(source)) {
        return [];
      }
      return [{ path: filePath, signals }];
    });
}

function findingsFor(snapshot, paths, components, validationEvidence) {
  const findings = [];
  const add = (id, severity, title, evidence, recommendation, command) =>
    findings.push({
      id,
      severity,
      title,
      evidence,
      recommendation,
      ...(command ? { command } : {}),
    });
  for (const entry of selectedReactSourceFiles(snapshot.tree, snapshot.tree.length)) {
    const content = snapshot.files[entry.path];
    if (typeof content !== "string") {
      continue;
    }
    for (const finding of analyzeReactUpdateBoundaries(entry.path, content)) {
      const concrete = finding.kind !== "broad-context-update-risk";
      findings.push({
        id: `REMOTE-REACT-${stableId(`${entry.path}:${finding.startLine}:${finding.startColumn}:${finding.kind}`)}`,
        severity: concrete ? "medium" : "low",
        title: finding.message,
        evidence: `${entry.path}:${finding.startLine}:${finding.startColumn}: ${finding.message}`,
        recommendation: finding.recommendation,
        command: "coding-tooling findings --json",
        conventionId: finding.conventionId,
        location: {
          path: entry.path,
          startLine: finding.startLine,
          startColumn: finding.startColumn,
          endLine: finding.endLine,
          endColumn: finding.endColumn,
        },
      });
    }
  }
  const config = parseJson(snapshot.files[".coding-tooling.json"]);
  if (!paths.has(".coding-tooling.json")) {
    add(
      "REMOTE-FOUNDATION-001",
      "high",
      "coding-tooling foundation is missing",
      ".coding-tooling.json is absent.",
      "Inspect the bootstrap plan before applying repository foundations.",
      "coding-tooling bootstrap plan --json",
    );
  } else if (config?.schemaVersion !== 1) {
    add(
      "REMOTE-FOUNDATION-002",
      "high",
      "coding-tooling config could not be validated",
      ".coding-tooling.json is not readable as a schemaVersion 1 config.",
      "Validate or repair the local repository configuration.",
      "coding-tooling conformance --json",
    );
  }

  if (validationEvidence.status === "finding" && validationEvidence.reason === "no-ci-config") {
    add(
      "REMOTE-CI-001",
      "high",
      "No CI configuration detected",
      "No supported GitHub Actions or external CI configuration was found.",
      "Add deterministic CI around repository-declared validation capabilities.",
    );
  } else if (
    validationEvidence.status === "finding" &&
    validationEvidence.reason === "automation-without-validation-evidence"
  ) {
    add(
      "REMOTE-CI-002",
      "high",
      "Automation exists without proven validation",
      `${validationEvidence.githubWorkflowPaths.length} GitHub Actions workflow file(s) exist, but none of the inspected workflows mechanically proves a relevant trigger plus a repository validation invocation.`,
      "Wire a repository-declared validation capability or coding-tooling action into pull-request or default-branch CI.",
    );
  } else if (validationEvidence.status === "incomplete") {
    add(
      "REMOTE-CI-003",
      "medium",
      "Remote CI validation evidence is incomplete",
      "Not every discovered GitHub Actions workflow could be inspected within the remote evidence boundary.",
      "Use local or hosted repository evidence before deciding whether validation is absent.",
    );
  }

  for (const gap of deploymentRuntimeParityGaps(snapshot)) {
    add(
      `REMOTE-DEPLOY-${stableId(gap.path)}`,
      "medium",
      "Pages runtime variant is not verified from the deploy artifact",
      `${gap.path} contains ${gap.signals.join(", ")} without a proven producer → runtime-verifier → deploy chain for that artifact.`,
      "Validate the exact produced Pages artifact under its production runtime/base-path conditions before deployment.",
    );
  }

  const renovate = [...paths].some((path) =>
    ["renovate.json", "renovate.json5", ".github/renovate.json"].includes(path),
  );
  const dependabot = paths.has(".github/dependabot.yml") || paths.has(".github/dependabot.yaml");
  if (renovate && dependabot) {
    add(
      "REMOTE-UPDATER-001",
      "high",
      "Dependency updaters overlap",
      "Both Renovate and Dependabot config are present.",
      "Keep one updater authoritative for overlapping ecosystems.",
    );
  } else if (!renovate && !dependabot) {
    add(
      "REMOTE-UPDATER-002",
      "medium",
      "No dependency updater detected",
      "Neither Renovate nor Dependabot config was found.",
      "Adopt the shared Renovate foundation when appropriate.",
      "coding-tooling bootstrap plan --json",
    );
  }

  const workspaceConflict = workspaceToolchainConflict(components);
  if (workspaceConflict) {
    const owner = workspaceConflict.root?.identity;
    const members = workspaceConflict.members
      .map(
        (member) =>
          `${member.path} (${member.identity?.runtime ?? "unknown"}@${member.identity?.version ?? "unknown"})`,
      )
      .join(", ");
    add(
      "REMOTE-ENV-008",
      "high",
      "Workspace package toolchain identities conflict",
      `package.json establishes ${owner?.runtime ?? "unknown"}@${owner?.version ?? "unknown"} for the declared workspace; conflicting members: ${members}.`,
      "Keep one canonical workspace toolchain identity; remove redundant member pins or align explicit member identities with the workspace owner.",
    );
  }

  for (const component of components.filter((item) => item.kind === "package")) {
    const outcome = component.toolchain;
    if (outcome.reason === "workspace-toolchain-conflict") {
      continue;
    }
    if (outcome.status === "satisfied") {
      continue;
    }
    const suffix = component.path === "." ? "" : `-${stableId(component.path)}`;
    const nestedPrefix = component.path === "." ? "" : `${component.name}: `;
    if (outcome.status === "unsupported") {
      add(
        `REMOTE-ENV-007${suffix}`,
        "medium",
        `${nestedPrefix}Package toolchain is unsupported by remote preflight`,
        `${component.evidence.facts.packageManager.provenance.path} declares ${component.evidence.facts.packageManager.value ?? "an unsupported package manager"}.`,
        "Treat package toolchain status as unsupported until a deterministic adapter is available.",
      );
      continue;
    }
    add(
      component.path === "." ? "REMOTE-ENV-001" : `REMOTE-ENV-006${suffix}`,
      "medium",
      `${nestedPrefix}${outcome.runtime === "bun" ? "Bun" : "Node"} toolchain declaration is missing`,
      `${component.name} has no component-local ${outcome.runtime === "bun" ? "Bun" : "Node"} version declaration.`,
      component.path === "."
        ? "Commit bun.lock for a Bun component (it runs the latest stable Bun and declares no version), or declare Node in .node-version when Node participates in validation; any Node version or channel is accepted because toolchains track the latest stable release."
        : "Declare the nested component toolchain explicitly; remote preflight does not inherit unrelated root pins without a proven workspace relationship.",
    );
  }

  for (const component of components.filter(
    (item) => item.kind === "rust" || item.kind === "dotnet",
  )) {
    const outcome = component.toolchain;
    if (outcome.status === "satisfied") {
      continue;
    }
    const suffix = component.path === "." ? "" : `-${stableId(component.path)}`;
    const prefix = component.path === "." ? "" : `${component.name}: `;
    const runtime = component.kind === "rust" ? "Rust" : ".NET SDK";
    const missing = outcome.reason === "project-toolchain-missing";
    const id = component.kind === "rust" && missing ? "REMOTE-ENV-002" : "REMOTE-ENV-009";
    add(
      `${id}${suffix}`,
      outcome.status === "incomplete" || outcome.status === "unsupported" ? "low" : "medium",
      `${prefix}${runtime} toolchain ${missing ? "declaration is missing" : `evidence is ${outcome.status}`}`,
      `${outcome.declaration ?? component.path}: ${outcome.reason}.`,
      "Inspect the component-scoped declaration and run local environment verification; remote evidence does not establish the active installed toolchain.",
    );
  }
  for (const component of components) {
    const outcome = component.testEvidence;
    const suffix = component.path === "." ? "" : `-${stableId(component.path)}`;
    const nestedPrefix = component.path === "." ? "" : `${component.name}: `;
    if (outcome.status === "finding" && outcome.reason === "no-rust-test-evidence") {
      add(
        `REMOTE-TEST-001${suffix}`,
        "high",
        `${nestedPrefix}No structural Rust test evidence detected`,
        `${outcome.inspectedSourcePathCount} component-owned Rust source file(s) were inspected without a separate test path or an inline Rust test marker.`,
        "Use local deterministic findings before scaffolding tests.",
        "coding-tooling findings --json",
      );
    } else if (outcome.status === "finding") {
      add(
        `REMOTE-TEST-001${suffix}`,
        "high",
        `${nestedPrefix}No structural test files detected`,
        `${outcome.productionPathCount} component-owned production source file(s) were detected but no separate test-like files were found.`,
        "Use local deterministic findings before scaffolding tests.",
        "coding-tooling findings --json",
      );
    } else if (outcome.reason === "rust-source-content-incomplete") {
      add(
        `REMOTE-TEST-002${suffix}`,
        "low",
        `${nestedPrefix}Rust structural test evidence is incomplete`,
        `${outcome.inspectedSourcePathCount} of ${outcome.productionPathCount} component-owned Rust source file(s) were inspected, and no separate test path or inline Rust test marker was observed in the available content.`,
        "Use local deterministic findings and test execution before deciding that Rust tests are missing.",
        "coding-tooling findings --json",
      );
    }
  }

  let declaredRequiredCapabilities;
  if (config?.schemaVersion !== 1) {
    declaredRequiredCapabilities = null;
  } else if (Array.isArray(config.requiredCapabilities)) {
    declaredRequiredCapabilities = config.requiredCapabilities.filter(
      (capability) => typeof capability === "string",
    );
  } else {
    declaredRequiredCapabilities = [];
  }
  if (declaredRequiredCapabilities !== null) {
    const available = new Set(
      components.flatMap((component) =>
        Object.entries(component.capabilities ?? {})
          .filter(([, command]) => validCommand(command))
          .map(([capability]) => capability),
      ),
    );
    const missing = declaredRequiredCapabilities
      .filter((capability) => !available.has(capability))
      .toSorted();
    if (missing.length) {
      add(
        "REMOTE-CAPABILITY-REQUIRED",
        "medium",
        "Required validation capabilities are unavailable",
        `Missing repository-declared capabilities: ${missing.join(", ")}.`,
        "Provide the capability through a discovered component command or .coding-tooling.json capabilityCommands.",
        "coding-tooling conformance --json",
      );
    }
  } else {
    for (const component of components.filter((item) => item.kind === "package")) {
      const outcomes = canonicalPackageCapabilityOutcomes(component.evidence);
      const incomplete = outcomes.filter((outcome) => outcome.status === "incomplete");
      if (incomplete.length) {
        add(
          `REMOTE-CAPABILITY-${stableId(component.path)}`,
          "medium",
          `${component.name} conventional script evidence is incomplete`,
          `Could not establish conventional package-script evidence for: ${incomplete.map((outcome) => outcome.capability).join(", ")}.`,
          "Run local deterministic analysis before treating these conventional scripts as present or absent.",
          "coding-tooling inspect --json",
        );
        continue;
      }
      const missing = outcomes
        .filter((outcome) => outcome.status === "finding")
        .map((outcome) => outcome.capability);
      if (missing.length) {
        add(
          `REMOTE-CAPABILITY-${stableId(component.path)}`,
          "medium",
          `${component.name} lacks conventional package scripts`,
          `Conventional package scripts absent: ${missing.join(", ")}.`,
          "Treat this as package-shape guidance; repository-declared capabilities remain authoritative when configured.",
        );
      }
    }
  }

  if (!paths.has("AGENTS.md")) {
    add(
      "REMOTE-AGENT-001",
      "low",
      "No repository-specific AGENTS.md detected",
      "AGENTS.md is absent at repository root.",
      "Keep repository-specific guidance and exceptions in AGENTS.md.",
    );
  }

  if (snapshot.revisionUnavailable) {
    add(
      "REMOTE-SOURCE-004",
      "medium",
      "Exact default-branch revision is unavailable",
      "Remote preflight could not establish an immutable default-branch revision before loading repository content.",
      "Treat the remote result as incomplete until exact revision provenance can be observed.",
    );
  }
  if (snapshot.treeTruncated) {
    add(
      "REMOTE-SOURCE-001",
      "high",
      "GitHub tree was truncated",
      "GitHub reported truncated=true for the recursive tree.",
      "Treat this result as incomplete and run coding-tooling locally.",
    );
  }
  if (snapshot.manifestFetchTruncated) {
    add(
      "REMOTE-SOURCE-002",
      "high",
      "Manifest analysis hit the remote fetch budget",
      "At least one package.json was not fetched.",
      "Clone the repository for complete component discovery.",
    );
  }
  if (snapshot.unreadablePaths.length) {
    add(
      "REMOTE-SOURCE-003",
      "high",
      "Selected GitHub content could not be read",
      snapshot.unreadablePaths.join(", "),
      "Treat this result as incomplete and use local analysis.",
    );
  }
  if ((snapshot.unreadableRustSourcePaths ?? []).length) {
    add(
      "REMOTE-SOURCE-005",
      "medium",
      "Selected Rust source evidence could not be read",
      snapshot.unreadableRustSourcePaths.join(", "),
      "Treat Rust inline-test evidence as incomplete and use local analysis.",
    );
  }

  const rank = { high: 0, medium: 1, low: 2, info: 3 };
  return findings.toSorted(
    (left, right) => rank[left.severity] - rank[right.severity] || left.id.localeCompare(right.id),
  );
}

function validationEvidenceFor(snapshot, paths, components) {
  const workflowPaths = [...paths]
    .filter((path) => /^\.github\/workflows\/.+\.ya?ml$/i.test(path))
    .toSorted();
  const externalCiPaths = [...paths].filter(isExternalCiPath).toSorted();
  const declaredCommands = components.flatMap((component) =>
    Object.values(component.capabilities ?? {})
      .filter(Array.isArray)
      .map((command) => ({
        command: command.join(" "),
        workingDirectory: component.path,
      })),
  );
  const packageScripts = components.flatMap((component) => {
    if (component.kind !== "package") {
      return [];
    }
    const scripts = component.evidence?.facts?.scripts;
    if (scripts?.status !== "available") {
      return [];
    }
    const manager =
      component.toolchain?.manager === "bun" || component.toolchain?.manager === "npm"
        ? component.toolchain.manager
        : packageCommandManager(component.evidence);
    if (manager !== "bun" && manager !== "npm") {
      return [];
    }
    return [
      {
        workingDirectory: component.path,
        manager,
        scripts: scripts.value,
      },
    ];
  });
  const workflows = workflowPaths
    .filter((path) => typeof snapshot.files[path] === "string")
    .map((path) => ({ path, content: snapshot.files[path] }));
  return remoteValidationOutcome({
    workflowPaths,
    workflows,
    externalCiPaths,
    workflowFetchTruncated: Boolean(snapshot.workflowFetchTruncated),
    defaultBranch: snapshot.repository.defaultBranch,
    declaredCommands,
    packageScripts,
    reusableWorkflows: snapshot.reusableWorkflows ?? [],
    reusableWorkflowEvidenceIncomplete: snapshot.reusableWorkflowAcquisition?.complete === false,
    localActionIsCodingTooling: isCodingToolingAction(snapshot.files["action.yml"]),
  });
}

function rustInlineTestEvidencePresent(content) {
  const code = rustCodeWithoutCommentsAndStrings(content);
  return (
    /^\s*#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/m.test(code) ||
    /^\s*#\s*\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^\]]*\))?\s*\]/m.test(code)
  );
}

function rustCodeWithoutCommentsAndStrings(content) {
  const source = String(content);
  let result = "";
  let index = 0;
  let blockCommentDepth = 0;
  while (index < source.length) {
    if (blockCommentDepth > 0) {
      if (source.startsWith("/*", index)) {
        result += "  ";
        blockCommentDepth += 1;
        index += 2;
      } else if (source.startsWith("*/", index)) {
        result += "  ";
        blockCommentDepth -= 1;
        index += 2;
      } else {
        result += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }
    if (source.startsWith("//", index)) {
      while (index < source.length && source[index] !== "\n") {
        result += " ";
        index += 1;
      }
      continue;
    }
    if (source.startsWith("/*", index)) {
      result += "  ";
      blockCommentDepth = 1;
      index += 2;
      continue;
    }

    const rawString = rustRawStringStart(source, index);
    if (rawString) {
      const closing = `"${rawString.hashes}`;
      result += " ".repeat(rawString.length);
      index += rawString.length;
      while (index < source.length && !source.startsWith(closing, index)) {
        result += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      const closingLength = source.startsWith(closing, index) ? closing.length : 0;
      result += " ".repeat(closingLength);
      index += closingLength;
      continue;
    }

    const stringStart = rustStringStart(source, index);
    if (stringStart > 0) {
      result += " ".repeat(stringStart);
      index += stringStart;
      while (index < source.length) {
        if (source[index] === "\\") {
          const escapedLength = index + 1 < source.length ? 2 : 1;
          result += " ".repeat(escapedLength);
          index += escapedLength;
          continue;
        }
        const character = source[index];
        result += character === "\n" ? "\n" : " ";
        index += 1;
        if (character === '"') {
          break;
        }
      }
      continue;
    }

    result += source[index];
    index += 1;
  }
  return result;
}

function rustRawStringStart(source, index) {
  if (index > 0 && /[A-Za-z0-9_]/.test(source[index - 1])) {
    return null;
  }
  const match = source.slice(index).match(/^(?:br|cr|r)(#{0,255})"/);
  return match ? { length: match[0].length, hashes: match[1] } : null;
}

function rustStringStart(source, index) {
  if (source[index] === '"') {
    return 1;
  }
  if (
    (source.startsWith('b"', index) || source.startsWith('c"', index)) &&
    (index === 0 || !/[A-Za-z0-9_]/.test(source[index - 1]))
  ) {
    return 2;
  }
  return 0;
}

function isExternalCiPath(path) {
  return [
    ".circleci/config.yml",
    ".circleci/config.yaml",
    ".gitlab-ci.yml",
    ".gitlab-ci.yaml",
    ".travis.yml",
    "Jenkinsfile",
    "azure-pipelines.yml",
    "azure-pipelines.yaml",
    ".buildkite/pipeline.yml",
    ".buildkite/pipeline.yaml",
  ].includes(path);
}

function isCodingToolingAction(content) {
  if (typeof content !== "string") {
    return false;
  }
  return (
    /Run coding tooling/i.test(content) &&
    /src\/cli\.ts/.test(content) &&
    /\.coding-tooling\.json/.test(content)
  );
}

function componentOwnedPaths(paths, components, component, predicate) {
  return [...paths]
    .filter((path) => {
      if (
        isIgnoredAnalysisPath(path) ||
        !predicate(path) ||
        !componentSupportsSourceKind(component, path)
      ) {
        return false;
      }
      return mostSpecificOwners(components, path).some(
        (owner) => componentIdentity(owner) === componentIdentity(component),
      );
    })
    .toSorted();
}

function mostSpecificOwners(components, path) {
  const matches = components.filter(
    (component) =>
      componentSupportsSourceKind(component, path) && componentContains(component, path),
  );
  if (matches.length === 0) {
    return [];
  }
  const maximumPathLength = Math.max(
    ...matches.map((component) => normalizedComponentPath(component).length),
  );
  return matches.filter(
    (component) => normalizedComponentPath(component).length === maximumPathLength,
  );
}

function componentSupportsSourceKind(component, path) {
  if (component.kind === "package") {
    return /\.(?:[cm]?[jt]sx?)$/i.test(path);
  }
  if (component.kind === "rust") {
    return /\.rs$/i.test(path);
  }
  if (component.kind === "dotnet") {
    return /\.cs$/i.test(path);
  }
  return false;
}

function componentContains(component, path) {
  const directory = normalizedComponentPath(component);
  return !directory || path === directory || path.startsWith(`${directory}/`);
}

function normalizedComponentPath(component) {
  return component.path === "." ? "" : component.path;
}

function componentIdentity(component) {
  return `${component.kind}:${component.path}:${component.name}`;
}

function priority(path) {
  if (path === ".coding-tooling.json") {
    return 0;
  }
  if (CONTEXT_FILES.has(path)) {
    return 1;
  }
  if (path === "package.json" || path === "Cargo.toml") {
    return 2;
  }
  if (basename(path) === ".node-version") {
    return 20 + path.split("/").length;
  }
  return 10 + path.split("/").length;
}

function parseJson(value) {
  try {
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function isTestPath(path) {
  const lower = path.toLowerCase();
  return (
    /(^|\/)(tests?|__tests__)\//.test(lower) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(lower) ||
    /(test|tests)\.cs$/.test(lower)
  );
}

function isIgnoredAnalysisPath(path) {
  return path.split("/").some((segment) => IGNORED_ANALYSIS_SEGMENTS.has(segment));
}

function isProductionSource(path) {
  const lower = path.toLowerCase();
  if (isIgnoredAnalysisPath(path) || isTestPath(path)) {
    return false;
  }
  return !/\.stories\.[cm]?[jt]sx?$/.test(lower) && /\.(ts|tsx|js|jsx|mjs|cjs|rs|cs)$/.test(lower);
}

function stableId(value) {
  let hash = 2166136261;
  for (const character of value) {
    hash = Math.imul((hash ^ character.charCodeAt(0)) >>> 0, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").toUpperCase();
}

function basename(path) {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

function dirname(path) {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
}

function joinPath(directory, name) {
  return directory ? `${directory}/${name}` : name;
}
