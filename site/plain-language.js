// Turns analysis results into the sentences the page shows. Pure functions, no DOM.

const SEVERITY_NAMES = { high: "Urgent", medium: "Medium", low: "Low" };

export function severityName(severity) {
  return SEVERITY_NAMES[severity] ?? severity;
}

export function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

export function verdict(analysis) {
  const { findingCount, highPriorityFindingCount: urgent, status } = analysis.summary;
  const smaller = findingCount - urgent;
  let text;
  if (urgent) {
    text = `${plural(urgent, "urgent problem")} found`;
    text += smaller ? `, and ${plural(smaller, "smaller one")}.` : ".";
  } else if (smaller) {
    text = `No urgent problems found, but ${plural(smaller, "smaller one")}.`;
  } else {
    text = "No problems found.";
  }
  return status === "incomplete"
    ? `${text} Parts of the repository could not be read or judged from here, so there may be more.`
    : text;
}

// The analyzer words findings for agents. These are the same findings for a first-time reader.
const FINDING_MEANINGS = [
  [
    "REMOTE-FOUNDATION-001",
    "This repository is not set up for coding-tooling",
    "Only matters if you want to use the tool here. It then needs a .coding-tooling.json file.",
  ],
  [
    "REMOTE-FOUNDATION-002",
    "The coding-tooling settings file cannot be read",
    "Repair .coding-tooling.json.",
  ],
  [
    "REMOTE-CI-001",
    "Nothing checks changes automatically",
    "Add a CI workflow that runs the repository's tests and linters.",
  ],
  [
    "REMOTE-CI-002",
    "Workflows exist, but none could be shown to check changes",
    "Make a workflow run the repository's own check command on pull requests.",
  ],
  [
    "REMOTE-EXECUTION-LOCK",
    "CI may use other dependency versions than the lockfile lists",
    "Use the install or test command that keeps to the lockfile, such as cargo test --locked or npm ci.",
  ],
  [
    "REMOTE-UPDATER-001",
    "Two tools update the same dependencies",
    "Keep either Renovate or Dependabot.",
  ],
  [
    "REMOTE-UPDATER-002",
    "Nothing keeps the dependencies up to date",
    "Set up Renovate or Dependabot.",
  ],
  [
    "REMOTE-TEST-001",
    "No tests found",
    "Look for tests kept in an unusual place. If there are none, add the first one.",
  ],
  [
    "REMOTE-GOVERNANCE-001",
    "The merge rules in the settings file are not switched on at GitHub",
    "Require the named checks for the default branch on GitHub.",
  ],
  [
    "REMOTE-AGENT-001",
    "Coding agents get no instructions here",
    "Add an AGENTS.md file with the repository's own rules.",
  ],
];

export function findingMeaning(finding) {
  const found = FINDING_MEANINGS.find(([id]) => finding.id.startsWith(id));
  if (!found) {
    return null;
  }
  const [id, title, action] = found;
  // Test findings name the component they are about at the start of the title.
  const component = id === "REMOTE-TEST-001" ? finding.title.match(/^(.+?): /)?.[1] : null;
  return { title: component ? `${title} in ${component}` : title, action };
}

export function resultName(status) {
  return (
    { ready: "No urgent problems", "needs-attention": "Needs work", incomplete: "Partly checked" }[
      status
    ] ?? status
  );
}

const CI_WORDS = {
  passing: "checks pass",
  failing: "checks fail",
  pending: "checks are running",
  missing: "no checks reported",
  incomplete: "check results incomplete",
};

export function workDetails(candidate) {
  const draft = candidate.signals.includes("draft");
  const parts = [];
  if (candidate.kind === "pull-request") {
    parts.push(draft ? "Draft pull request" : "Pull request, ready for review");
  } else {
    parts.push("Issue");
  }
  if (candidate.ci) {
    parts.push(CI_WORDS[candidate.ci.status] ?? `checks: ${candidate.ci.status}`);
  }
  if (candidate.updatedAt) {
    parts.push(`updated ${shortDate(candidate.updatedAt)}`);
  }
  if (candidate.author) {
    parts.push(`by ${candidate.author}`);
  }
  return parts.join(" · ");
}

export function workNextStep(candidate) {
  if (candidate.nextStep?.kind === "checklist-item" && candidate.nextStep.text) {
    return `Next open box: ${withoutMarkup(candidate.nextStep.text)}`;
  }
  return candidate.nextStep?.kind === "reconcile-completed-checklist"
    ? "All boxes are ticked. Check whether the issue can be closed."
    : null;
}

// Issue text is shown as plain text, so drop hidden comments and keep only the label of a link.
function withoutMarkup(markdown) {
  return markdown
    .replaceAll(/<!--.*?-->/g, "")
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
}

export function workInstruction(candidate) {
  if (candidate.kind !== "pull-request") {
    return "Work on issue";
  }
  if (candidate.ci?.status === "failing") {
    return "Fix the failing checks of pull request";
  }
  return candidate.signals.includes("draft") ? "Finish draft pull request" : "Review pull request";
}

export function repositoryDetails(candidate) {
  const parts = [
    `${plural(candidate.openItemCount, "open issue or pull request", "open issues and pull requests")}`,
  ];
  if (candidate.lastActivityAt) {
    parts.push(`last changed ${shortDate(candidate.lastActivityAt)}`);
  }
  if (candidate.language) {
    parts.push(candidate.language);
  }
  if (candidate.fork) {
    parts.push("fork");
  }
  return parts.join(" · ");
}

export function measurements(kpis) {
  const checklist = kpis?.work?.checklist;
  const contracts = kpis?.publicContracts?.contracts;
  const endpoints = kpis?.publicContracts?.httpEndpoints;
  const checks = kpis?.verification?.checks;
  const rows = [
    {
      name: "Task boxes still open",
      value:
        checklist?.total > 0
          ? `${checklist.remaining} open, ${checklist.completed} of ${checklist.total} done`
          : null,
      state: evidenceState(checklist),
      note: "Counted in the 20 most recently updated issues and pull requests.",
    },
    {
      name: "Checks passed",
      value: share(checks?.passed, checks?.planned),
      state: evidenceState(kpis?.verification),
      note: "Format, lint, type and test commands from the repository's last scored run.",
    },
    {
      name: "Functions run by tests",
      value: share(kpis?.testCoverage?.functions?.covered, kpis?.testCoverage?.functions?.total),
      state: evidenceState(kpis?.testCoverage),
      note: "The tests run these functions. It does not show that they check the result.",
    },
    {
      name: "Lines run by tests",
      value: share(kpis?.testCoverage?.lines?.covered, kpis?.testCoverage?.lines?.total),
      state: evidenceState(kpis?.testCoverage),
      note: "Measured by the repository's own test run.",
    },
    {
      name: "Public interfaces with a passing check",
      value: share(contracts?.verified, contracts?.discovered),
      state: evidenceState(kpis?.publicContracts),
      note: "Interfaces the repository offers to others. One without a passing check does not count.",
    },
    {
      name: "HTTP endpoints with a passing check",
      value: share(endpoints?.verified, endpoints?.discovered),
      state: evidenceState(kpis?.publicContracts),
      note: "Same rule as above, for web endpoints.",
    },
  ];
  return {
    measured: rows.filter((row) => row.value !== null),
    missing: rows.filter((row) => row.value === null).map((row) => row.name.toLowerCase()),
  };
}

function share(part, whole) {
  if (part == null || !whole) {
    return null;
  }
  const percent = ((part / whole) * 100).toFixed(1).replace(/\.0$/, "");
  return `${part} of ${whole} (${percent}%)`;
}

function evidenceState(kpi) {
  if (kpi?.freshness === "stale") {
    return "Measured for an older version";
  }
  return kpi?.status === "incomplete" ? "Partly measured" : "Measured";
}

export function requestFailure(input) {
  const { error, limit = {}, repository = null, online = true, now = new Date() } = input;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (limit.limited) {
    return {
      kind: "limited",
      title: "GitHub is not answering more requests from your network right now",
      text: `GitHub allows 60 requests an hour without signing in, counted for everyone on your network together. That number is used up. ${resetSentence(limit.resetAt, now)}`,
    };
  }
  if (!online || error instanceof TypeError) {
    return {
      kind: "offline",
      title: "GitHub could not be reached",
      text: "Check your internet connection, or whether a browser extension blocks api.github.com. Then try again.",
    };
  }
  if (/not found/i.test(message)) {
    return {
      kind: "not-found",
      title: repository ? `No public repository named ${repository}` : "Not found on GitHub",
      text: "Check the spelling. Private repositories cannot be read here; use the command-line tool for those.",
    };
  }
  return { kind: "other", title: "GitHub's answer could not be used", text: message };
}

export function resetSentence(resetAt, now = new Date()) {
  const minutes = resetAt ? Math.ceil((new Date(resetAt) - now) / 60_000) : Number.NaN;
  if (!Number.isFinite(minutes)) {
    return "It is available again within an hour.";
  }
  if (minutes <= 0) {
    return "It is available again now.";
  }
  return `It is available again at ${clock(resetAt)}, in ${plural(minutes, "minute")}.`;
}

export function age(from, now = new Date()) {
  const minutes = Math.max(0, Math.round((now - new Date(from)) / 60_000));
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${plural(minutes, "minute")} ago`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48
    ? `${plural(hours, "hour")} ago`
    : `${plural(Math.round(hours / 24), "day")} ago`;
}

export function clock(value) {
  return new Date(value).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" });
}

export function shortDate(value) {
  return new Date(value).toLocaleDateString("en", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}
