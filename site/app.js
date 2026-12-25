import { analysisJson } from "./github-analysis.js";
import { createGithubTransport } from "./github-transport.js";
import { nextWorkJson } from "./next-work.js";
import {
  age,
  clock,
  findingMeaning,
  measurements,
  plural,
  repositoryDetails,
  requestFailure,
  resultName,
  severityName,
  shortDate,
  verdict,
  workDetails,
  workInstruction,
  workNextStep,
} from "./plain-language.js";
import { parseRepositoryReference } from "./preflight.js";
import { DEFAULT_DISCOVERY_OWNER, discoveryJson } from "./repository-discovery.js";
import { createSavedResults } from "./saved-results.js";

const RESULT_REUSE_MS = 60 * 60 * 1000;
const LIST_REUSE_MS = 10 * 60 * 1000;

const byId = (id) => document.querySelector(`#${id}`);
const form = document.querySelector("form");
const input = byId("repository");
const inputError = byId("repository-error");
const status = byId("status");
const progress = byId("progress");
const notice = byId("notice");
const output = byId("output");
const discovery = byId("repository-discovery");
const discoveryStatus = byId("discovery-status");
const nextWork = byId("next-work");
const nextWorkStatus = byId("next-work-status");
const saved = createSavedResults(browserStorage());
const pageTitle = document.title;
let controller;

form.addEventListener("submit", (event) => {
  event.preventDefault();
  start(input.value);
});
input.addEventListener("input", () => showInputError(null));
byId("example-repository").addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey) {
    return;
  }
  event.preventDefault();
  start("moritzbrantner/coding-tooling");
});
window.addEventListener("popstate", () => location.reload());

const searchParams = new URL(location.href).searchParams;
const initial = searchParams.get("repo");
if (initial) {
  input.value = initial;
  start(initial, { ref: searchParams.get("ref"), reuse: true });
} else {
  discovery.hidden = false;
  loadDiscovery(searchParams.get("owner") ?? DEFAULT_DISCOVERY_OWNER).catch((error) =>
    console.error(error),
  );
}

function start(value, options) {
  run(value, options).catch((error) => console.error(error));
}

async function run(value, { ref = null, reuse = false } = {}) {
  const reference = readReference(value);
  if (!reference) {
    showInputError(
      value.trim()
        ? "This is not a repository address. Write owner/name, for example moritzbrantner/coding-tooling."
        : "Enter a repository first, for example moritzbrantner/coding-tooling.",
    );
    return;
  }
  const name = `${reference.owner}/${reference.name}`;
  showInputError(null);
  input.value = name;

  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  showNotice(null);
  output.hidden = true;
  document.title = pageTitle;

  const earlier = saved.read("analysis", name);
  if (reuse && ref && earlier?.value.repository.revision === ref && isFresh(earlier)) {
    showResult(earlier.value, {
      signal,
      message: `Showing the result from ${age(earlier.savedAt)}, saved in this browser.`,
    });
    return;
  }

  setText(status, `Looking up ${name}…`);
  progress.hidden = false;
  status.scrollIntoView({ block: "center" });
  const transport = createGithubTransport({
    onProgress: ({ stage, filesRead }) => {
      if (signal.aborted) {
        return;
      }
      if (stage === "listing") {
        setText(status, `Listing the files of ${name}…`);
      } else if (filesRead % 5 === 0) {
        setText(status, `Reading ${name}: ${plural(filesRead, "file")} so far…`);
      }
    },
  });

  try {
    const analysis = await analysisJson(name, { signal, ref, fetchImpl: transport.fetch });
    if (signal.aborted) {
      return;
    }
    progress.hidden = true;
    const failure = transport.state.limited ? describe(null, transport, name) : null;
    if (failure && earlier) {
      showNotice(failure);
      showSaved(earlier, signal);
      return;
    }
    if (failure) {
      showNotice({
        ...failure,
        title: "This result is not complete",
        text: `GitHub stopped answering partway. Problems below may be wrong because information is missing. ${failure.text}`,
      });
    } else {
      saved.save("analysis", analysis.repository.fullName, analysis);
    }
    showResult(analysis, { signal, transport, message: finishedMessage(transport.state) });
  } catch (error) {
    if (error?.name === "AbortError" || signal.aborted) {
      return;
    }
    progress.hidden = true;
    const failure = describe(error, transport, name);
    showNotice(failure);
    if (earlier && failure.kind !== "not-found") {
      showSaved(earlier, signal);
    } else {
      setText(status, "");
    }
  }
}

function showSaved(entry, signal) {
  showResult(entry.value, {
    signal,
    message: `Showing the last result saved in this browser, from ${age(entry.savedAt)}.`,
  });
}

function showResult(analysis, { signal, transport, message }) {
  const name = analysis.repository.fullName;
  const url = new URL(location.href);
  const sameRepository = url.searchParams.get("repo")?.toLowerCase() === name.toLowerCase();
  url.search = "";
  url.hash = "";
  url.searchParams.set("repo", name);
  if (analysis.repository.revision) {
    url.searchParams.set("ref", analysis.repository.revision);
  }
  history[sameRepository ? "replaceState" : "pushState"](null, "", url);
  document.title = `${name} · coding-tooling`;
  input.value = name;
  render(analysis);
  setText(status, message);
  discovery.hidden = true;
  nextWork.hidden = false;
  byId("open-work-slot").append(nextWork);
  byId("repo-name").focus({ preventScroll: true });
  (notice.hidden ? byId("repo-name") : notice).scrollIntoView({ block: "start" });
  loadNextWork(name, { signal, transport, fillStep: true }).catch((error) => console.error(error));
}

function finishedMessage({ remaining, resetAt }) {
  if (remaining === null || !resetAt) {
    return "Checked just now.";
  }
  return `Checked just now. GitHub answers ${plural(remaining, "more request")} from your network until ${clock(resetAt)}. One check needs about 15.`;
}

async function loadDiscovery(owner) {
  setText(discoveryStatus, `Loading the repositories of ${owner}…`);
  byId("discovery-heading").textContent = `${owner}: repositories to look at next`;
  const earlier = saved.read("discovery", owner);
  let result = isFresh(earlier, LIST_REUSE_MS) ? earlier.value : null;
  const transport = createGithubTransport();
  if (!result) {
    try {
      result = await discoveryJson(owner, { fetchImpl: transport.fetch });
      saved.save("discovery", owner, result);
    } catch (error) {
      const failure = describe(error, transport);
      if (failure.kind === "not-found") {
        failure.title = `No GitHub user named ${owner}`;
        failure.text = "Check the spelling of the owner in the address.";
      }
      if (!discovery.hidden) {
        showNotice(failure);
      }
      result = earlier?.value ?? null;
    }
  }
  if (!result) {
    setText(discoveryStatus, "The list could not be loaded.");
    return;
  }
  renderDiscovery(result);
  setText(discoveryStatus, `List from ${age(result.generatedAt)}.`);
  const suggested = result.summary.suggestedRepository;
  if (suggested && !discovery.hidden) {
    nextWork.hidden = false;
    await loadNextWork(suggested, { transport });
  }
}

async function loadNextWork(repository, options = {}) {
  const { signal, fillStep = false } = options;
  const transport = options.transport ?? createGithubTransport();
  const target = byId("next-work-candidates");
  byId("next-work-repository").textContent = repository;
  machineLink("next-work-json-link", "./next-work.json/", { repo: repository });
  target.replaceChildren();
  setText(nextWorkStatus, `Loading open work in ${repository}…`);

  const earlier = saved.read("next-work", repository);
  let result = isFresh(earlier, LIST_REUSE_MS) ? earlier.value : null;
  let failure = null;
  if (!result) {
    try {
      result = await nextWorkJson(repository, { fetchImpl: transport.fetch, signal });
      if (!transport.state.limited) {
        saved.save("next-work", repository, result);
      }
    } catch (error) {
      if (error?.name === "AbortError") {
        return;
      }
      failure = describe(error, transport, repository);
      result = earlier?.value ?? null;
    }
  }
  // A newer check may have taken over the section while this one was loading.
  if (signal?.aborted || byId("next-work-repository").textContent !== repository) {
    return;
  }
  if (!result) {
    setText(nextWorkStatus, `Open work could not be loaded. ${failure.title}. ${failure.text}`);
    byId("next-steps-work")?.remove();
    return;
  }
  const more =
    result.source.pullsTruncated || result.source.issueWindowTruncated
      ? " Only the most recently updated ones were read."
      : "";
  setText(
    nextWorkStatus,
    `${failure ? `${failure.title}. This saved list is` : "List"} from ${age(result.generatedAt)}.${more}`,
  );
  target.replaceChildren(
    ...(result.candidates.length
      ? result.candidates.map(workRow)
      : [empty("No open pull requests or issues.")]),
  );
  if (fillStep) {
    renderWorkStep(result.candidates[0]);
  }
}

function renderDiscovery(result) {
  machineLink("discovery-json-link", "./discovery.json/", { owner: result.owner });
  byId("repository-candidates").replaceChildren(
    ...(result.candidates.length
      ? result.candidates.map(repositoryRow)
      : [empty(`${result.owner} has no active public repositories.`)]),
  );
}

function repositoryRow(candidate) {
  const button = element("button", "Check", "secondary");
  button.type = "button";
  button.setAttribute("aria-label", `Check ${candidate.fullName}`);
  button.addEventListener("click", () => start(candidate.fullName));
  const text = element("div");
  const heading = element("h3");
  heading.append(link(candidate.fullName, candidate.htmlUrl));
  text.append(heading);
  if (candidate.description) {
    text.append(element("p", candidate.description));
  }
  text.append(element("p", repositoryDetails(candidate), "muted"));
  return row(text, button);
}

function workRow(candidate) {
  const text = element("div");
  const heading = element("h3");
  heading.append(link(`#${candidate.number} ${candidate.title}`, candidate.htmlUrl));
  text.append(heading, element("p", workDetails(candidate), "muted"));
  const next = workNextStep(candidate);
  if (next) {
    text.append(element("p", next));
  }
  return row(text);
}

function row(...children) {
  const article = element("article", null, "row-item");
  article.append(...children);
  return article;
}

function render(analysis) {
  output.hidden = false;
  const { repository, summary } = analysis;
  byId("repo-name").textContent = repository.fullName;
  byId("repo-description").textContent = repository.description ?? "";
  const version = byId("repo-version");
  version.replaceChildren(link("Open on GitHub", repository.htmlUrl));
  if (repository.revision) {
    version.append(
      " · version ",
      link(repository.revision.slice(0, 8), `${repository.htmlUrl}/commit/${repository.revision}`),
    );
  }
  version.append(` · checked ${shortDate(analysis.generatedAt)}, ${clock(analysis.generatedAt)}`);

  byId("verdict").textContent = verdict(analysis);
  renderSteps(analysis.findings);
  byId("summary").replaceChildren(
    metric("Result", resultName(summary.status)),
    metric("Problems", summary.findingCount),
    metric("Components", summary.componentCount),
    metric("Technologies", summary.technologyCount),
  );
  renderFindings(analysis.findings);
  renderMeasurements(analysis.kpis);
  byId("technologies").replaceChildren(
    ...analysis.technologies.map((name) => element("span", name, "chip")),
  );
  renderComponents(analysis.components);

  const commands = analysis.agentHandoff.localCommands.join("\n");
  const json = `${JSON.stringify(analysis, null, 2)}\n`;
  byId("commands").textContent = commands;
  byId("json").textContent = json;
  copyOnClick(byId("copy-commands"), () => commands);
  copyOnClick(byId("copy-json"), () => json);
  copyOnClick(byId("copy-link"), () => location.href);
  byId("check-again").onclick = () => start(repository.fullName);
  byId("download-json").onclick = () =>
    download(`${repository.name}-coding-tooling-preflight.json`, json);
  machineLink("analysis-json-link", "./analysis.json/", {
    repo: repository.fullName,
    ref: repository.revision,
  });
}

function renderSteps(findings) {
  const urgent = findings.filter((finding) => finding.severity === "high");
  const chosen = urgent.length ? urgent.slice(0, 2) : findings.slice(0, 1);
  const work = element("li", "Looking for open work…", "muted");
  work.id = "next-steps-work";
  byId("next-steps").replaceChildren(
    ...chosen.map((finding) => {
      const item = element("li");
      const meaning = findingMeaning(finding);
      item.append(
        element("strong", meaning?.title ?? finding.title),
        element("p", meaning?.action ?? finding.recommendation),
      );
      return item;
    }),
    work,
  );
}

function renderWorkStep(candidate) {
  const item = byId("next-steps-work");
  if (!item) {
    return;
  }
  item.className = "";
  if (!candidate) {
    item.textContent = "There are no open pull requests or issues to pick up.";
    return;
  }
  const heading = element("strong", `${workInstruction(candidate)} `);
  heading.append(link(`#${candidate.number} ${candidate.title}`, candidate.htmlUrl));
  item.replaceChildren(heading, element("p", workDetails(candidate), "muted"));
}

function renderMeasurements(kpis) {
  const { measured, missing } = measurements(kpis);
  byId("kpi-table").hidden = measured.length === 0;
  byId("kpis").replaceChildren(
    ...measured.map((entry) => {
      const tableRow = element("tr");
      const name = element("th", entry.name);
      name.scope = "row";
      tableRow.append(
        name,
        cell(entry.value, "Result"),
        cell(entry.state, "How current"),
        cell(entry.note, "Meaning", "muted"),
      );
      return tableRow;
    }),
  );
  const missingText = byId("kpis-missing");
  missingText.hidden = missing.length === 0;
  missingText.replaceChildren(
    `No numbers for: ${missing.join(", ")}. A missing number is not a zero. `,
    link(
      "Where the numbers come from",
      "https://github.com/moritzbrantner/coding-tooling/blob/main/docs/analysis-kpis.md",
    ),
  );
}

function renderComponents(components) {
  const details = byId("component-details");
  details.open = components.length === 1;
  details.querySelector("summary").textContent = components.length
    ? `${plural(components.length, "component")} and their commands`
    : "No components found";
  byId("components").replaceChildren(
    ...(components.length
      ? components.map(componentCard)
      : [empty("No npm package, Rust crate or .NET project was recognised.")]),
  );
}

function componentCard(component) {
  const article = element("article", null, "card");
  const tags = element("div", null, "chips");
  tags.append(...component.technologies.map((name) => element("span", name, "chip")));
  const list = element("ul");
  for (const [name, command] of Object.entries(component.capabilities)) {
    const item = element("li");
    item.append(element("code", `${name}: ${command.join(" ")}`));
    list.append(item);
  }
  article.append(
    element("h3", component.name),
    element("p", `${component.kind} · ${component.path}`, "muted"),
    tags,
    list,
  );
  return article;
}

function renderFindings(findings) {
  const urgent = findings.filter((finding) => finding.severity === "high");
  const smaller = findings.filter((finding) => finding.severity !== "high");
  const details = byId("smaller-findings");
  details.hidden = smaller.length === 0;
  details.open = urgent.length === 0;
  details.querySelector("summary").textContent = plural(smaller.length, "smaller problem");
  details.querySelector("div").replaceChildren(...smaller.map(findingCard));
  byId("findings").replaceChildren(
    ...(urgent.length ? urgent.map(findingCard) : [empty("No urgent problems found.")]),
  );
}

function findingCard(finding) {
  const meaning = findingMeaning(finding);
  const article = element("article", null, `finding finding-${finding.severity}`);
  article.append(
    element("div", `${severityName(finding.severity)} · ${finding.id}`, "finding-label"),
    element("h3", finding.title),
    ...(meaning ? [element("p", `In plain words: ${meaning.title}. ${meaning.action}`)] : []),
    element("p", finding.evidence),
    element("p", finding.recommendation, "recommendation"),
  );
  if (finding.command) {
    article.append(element("code", finding.command, "command"));
  }
  return article;
}

function describe(error, transport, repository = null) {
  return requestFailure({
    error,
    limit: transport.state,
    repository,
    online: navigator.onLine,
  });
}

function showNotice(failure) {
  notice.hidden = !failure;
  if (!failure) {
    notice.replaceChildren();
    return;
  }
  notice.replaceChildren(element("strong", failure.title), element("p", failure.text));
  if (failure.kind !== "limited") {
    return;
  }
  const list = element("ul");
  for (const entry of saved.entries("analysis")) {
    const item = element("li");
    const open = link(entry.name, `./?${new URLSearchParams({ repo: entry.name })}`);
    open.addEventListener("click", (event) => {
      event.preventDefault();
      showNotice(null);
      controller?.abort();
      controller = new AbortController();
      showSaved(entry, controller.signal);
    });
    item.append(open, `, saved ${age(entry.savedAt)}`);
    list.append(item);
  }
  if (list.children.length) {
    notice.append(element("p", "Results saved in this browser:"), list);
  }
  const elsewhere = element("p", "These pages still work: ");
  elsewhere.append(
    link("repository landscape", "./landscape.html"),
    " and ",
    link("score history", "./score/"),
    ". The ",
    link("command-line tool", "https://github.com/moritzbrantner/coding-tooling#global-install"),
    " reads a local copy and has no such limit.",
  );
  notice.append(elsewhere);
}

function showInputError(message) {
  inputError.hidden = !message;
  inputError.textContent = message ?? "";
  input.setAttribute("aria-invalid", String(Boolean(message)));
  if (message) {
    input.focus();
  }
}

function readReference(value) {
  const text = value.trim().replace(/\/+$/, "");
  return parseRepositoryReference(/^(www\.)?github\.com\//i.test(text) ? `https://${text}` : text);
}

function isFresh(entry, limit = RESULT_REUSE_MS) {
  return Boolean(entry) && Date.now() - Date.parse(entry.savedAt) < limit;
}

function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function machineLink(id, path, parameters) {
  const url = new URL(path, location.href);
  url.search = "";
  for (const [name, value] of Object.entries(parameters)) {
    if (value) {
      url.searchParams.set(name, value);
    }
  }
  byId(id).href = url.href;
}

function copyOnClick(button, text) {
  button.dataset.label ??= button.textContent.trim();
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text());
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copying was blocked";
    }
    setTimeout(() => {
      button.textContent = button.dataset.label;
    }, 2000);
  };
}

function metric(label, value) {
  const box = element("div", null, "metric");
  box.append(element("span", label), element("strong", String(value)));
  return box;
}

function cell(text, label, className) {
  const node = element("td", text, className);
  node.dataset.label = label;
  return node;
}

function link(text, href) {
  const anchor = element("a", text);
  anchor.href = href;
  return anchor;
}

function empty(message) {
  return element("p", message, "empty");
}

function element(tag, text = null, className = "") {
  const node = document.createElement(tag);
  if (text !== null) {
    node.textContent = text;
  }
  if (className) {
    node.className = className;
  }
  return node;
}

function setText(target, message) {
  target.textContent = message;
}

function download(name, content) {
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(anchor.href);
}
