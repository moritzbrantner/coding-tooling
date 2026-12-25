const byId = (id) => document.querySelector(`#${id}`);
const fileInput = byId("report-file");
const jsonInput = byId("report-json");
const status = byId("status");
const results = byId("results");
const packagesBody = byId("packages");
const findingsSection = byId("findings-section");
const findingsRoot = byId("findings");

const PROBE_NAMES = { passed: "✓ Installs", failed: "✗ Does not install" };
const REASONS = {
  "peer-resolution-conflict": "The packages it asks for do not fit together.",
  "registry-unavailable": "The package registry could not be reached.",
  "resolver-command-failed": "npm failed for another reason.",
};
const SEVERITY_NAMES = { error: "Must be fixed", warning: "Warning" };

const EXAMPLE = {
  schemaVersion: 1,
  operation: "dependencies",
  status: "failed",
  data: {
    mode: "runtime",
    runtimeEvidence: "requested",
    packages: [
      {
        packageName: "example-widgets",
        manifestPath: "package.json",
        repositoryState: {
          status: "observed",
          lockfiles: ["package-lock.json"],
          declaredVersions: { react: "19.0.0" },
        },
        minimum: {
          status: "passed",
          selectedVersions: { react: "18.2.0", "example-icons": "2.0.0" },
        },
        fresh: {
          status: "failed",
          reason: "peer-resolution-conflict",
          specs: ["react@>=18.2.0", "example-icons@^2.0.0"],
          details: ["example-icons@2.4.0 asks for react@^18.0.0"],
        },
      },
    ],
    findings: [
      {
        code: "fresh-peer-resolution-drift",
        severity: "error",
        packageName: "example-widgets",
        mode: "fresh",
        message:
          "The oldest allowed versions install, but the newest ones do not. Someone who installs the package today gets an error.",
        details: ["example-icons@2.4.0 asks for react@^18.0.0, but react 19 is the newest match."],
      },
    ],
  },
};

function text(value) {
  return typeof value === "string" ? value : "";
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function strings(value) {
  return list(value).filter((item) => typeof item === "string");
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function versions(value) {
  return Object.entries(record(value)).map(([name, version]) => `${name} ${version}`);
}

export function normalizeDependencyResolutionReport(value) {
  const envelope = record(value);
  const data = record(envelope.data);
  if (envelope.schemaVersion !== 1 || envelope.operation !== "dependencies") {
    throw new Error(
      "This is not a dependency report. Open the file written by coding-tooling dependencies resolve --json.",
    );
  }
  const mode = text(data.mode);
  if (mode !== "runtime" && mode !== "static") {
    throw new Error("This report does not say how it was made, so its result cannot be trusted.");
  }
  return {
    status: text(envelope.status) || "unavailable",
    mode,
    runtimeEvidence: text(data.runtimeEvidence),
    packages: list(data.packages).map(record),
    findings: list(data.findings).map(record),
  };
}

export function reportStatusMessage(report) {
  if (report.mode !== "runtime" || report.runtimeEvidence !== "requested") {
    return "Not known: this report only read files. npm did not try to install anything.";
  }
  if (report.status === "unavailable") {
    return "Not known: npm could not finish the test. This does not mean that the package installs.";
  }
  if (report.status === "failed") {
    return "There is a problem that stops people from installing. See “Problems to fix” below.";
  }
  if (report.status === "passed") {
    return "The packages install with the oldest and with the newest allowed versions.";
  }
  return `The report's result is “${report.status}”.`;
}

function probeLines(value) {
  const probe = record(value);
  const lines = [PROBE_NAMES[probe.status] ?? "? Not known"];
  if (text(probe.reason)) {
    lines.push(REASONS[probe.reason] ?? probe.reason);
  }
  const chosen = versions(probe.selectedVersions);
  if (chosen.length > 0) {
    lines.push(`Installed: ${chosen.join(", ")}`);
  } else if (strings(probe.specs).length > 0) {
    lines.push(`Asked for: ${strings(probe.specs).join(", ")}`);
  }
  return [...lines, ...strings(probe.details).slice(0, 4)];
}

function repositoryLines(value) {
  const state = record(value);
  const lockfiles = strings(state.lockfiles);
  const lines = [lockfiles.length ? `Lockfile: ${lockfiles.join(", ")}` : "No lockfile"];
  const declared = versions(state.declaredVersions);
  if (declared.length > 0) {
    lines.push(`Develops with: ${declared.join(", ")}`);
  }
  return lines;
}

function cell(lines, label) {
  const td = document.createElement("td");
  td.dataset.label = label;
  const [first, ...rest] = lines;
  const lead = document.createElement("strong");
  lead.textContent = first;
  td.append(lead);
  for (const line of rest) {
    const item = document.createElement("p");
    item.textContent = line;
    td.append(item);
  }
  return td;
}

function renderPackages(report) {
  packagesBody.replaceChildren(
    ...report.packages.map((entry) => {
      const row = document.createElement("tr");
      const name = document.createElement("th");
      name.scope = "row";
      name.textContent = text(entry.packageName) || text(entry.manifestPath) || "Unnamed package";
      row.append(
        name,
        cell(repositoryLines(entry.repositoryState), "In this repository"),
        cell(probeLines(entry.minimum), "Oldest allowed versions"),
        cell(probeLines(entry.fresh), "Newest allowed versions"),
      );
      return row;
    }),
  );
  results.hidden = report.packages.length === 0;
}

function renderFindings(report) {
  findingsRoot.replaceChildren(
    ...report.findings.map((finding) => {
      const article = document.createElement("article");
      article.className = `finding finding-${finding.severity === "error" ? "high" : "medium"}`;
      const label = document.createElement("div");
      label.className = "finding-label";
      label.textContent = [
        SEVERITY_NAMES[finding.severity] ?? text(finding.severity),
        text(finding.packageName),
        text(finding.code),
      ]
        .filter(Boolean)
        .join(" · ");
      const message = document.createElement("h3");
      message.textContent = text(finding.message) || "The report gives no explanation.";
      article.append(label, message);
      for (const line of [text(finding.remediation), ...strings(finding.details)].filter(Boolean)) {
        const detail = document.createElement("p");
        detail.textContent = line;
        article.append(detail);
      }
      return article;
    }),
  );
  findingsSection.hidden = report.findings.length === 0;
}

function render(value, prefix = "") {
  status.dataset.state = "";
  try {
    const report = normalizeDependencyResolutionReport(value);
    renderPackages(report);
    renderFindings(report);
    const empty = report.packages.length === 0 ? " The report lists no packages." : "";
    status.textContent = `${prefix}${reportStatusMessage(report)}${empty}`;
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
}

function renderText(value) {
  if (!value.trim()) {
    showError("There is no text to read. Paste a report first.");
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    showError("This is not valid JSON. Copy the whole report, from the first { to the last }.");
    return;
  }
  render(parsed);
}

function showError(message) {
  results.hidden = true;
  findingsSection.hidden = true;
  status.dataset.state = "error";
  status.textContent = message;
}

byId("render-report").addEventListener("click", () => renderText(jsonInput.value));
byId("show-example").addEventListener("click", () =>
  render(EXAMPLE, "Example with made-up packages. "),
);
fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) {
    return;
  }
  const contents = await file.text();
  jsonInput.value = contents;
  renderText(contents);
});
