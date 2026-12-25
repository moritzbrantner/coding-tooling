import { plural } from "./plain-language.js";

const byId = (id) => document.querySelector(`#${id}`);
const filter = byId("filter");
const status = byId("status");

let snapshot;

filter.value = new URL(location.href).searchParams.get("q") ?? "";
filter.addEventListener("input", update);
byId("filter-form").addEventListener("submit", (event) => event.preventDefault());
byId("clear-filter").addEventListener("click", () => {
  filter.value = "";
  filter.focus();
  update();
});

try {
  const response = await fetch("./landscape.json", { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`landscape.json returned HTTP ${response.status}`);
  }
  snapshot = await response.json();
  render();
} catch (error) {
  status.dataset.state = "error";
  const reason = error instanceof Error ? error.message : String(error);
  status.textContent = `The repositories could not be loaded. Reload the page to try again. (${reason})`;
}

function update() {
  const url = new URL(location.href);
  if (filter.value.trim()) {
    url.searchParams.set("q", filter.value.trim());
  } else {
    url.searchParams.delete("q");
  }
  history.replaceState(null, "", url);
  render();
}

function render() {
  if (!snapshot) {
    return;
  }
  const query = filter.value.trim().toLowerCase();
  const graph = snapshot.graph ?? {};
  const all = graph.repositories ?? [];
  const declared = all.filter(isDeclared);
  const undeclared = all.filter((repository) => !isDeclared(repository));
  const responsibilities = [
    ...new Set([
      ...Object.keys(graph.authorityOwners ?? {}),
      ...(graph.adapterEdges ?? []).map((edge) => edge.capability),
    ]),
  ]
    .toSorted()
    .map((name) => ({ name, owners: graph.authorityOwners?.[name] ?? [], users: usersOf(name) }));
  const conflicts = graph.conflicts ?? [];

  const found = {
    declared: declared.filter((entry) => matches(entry, query)),
    undeclared: undeclared.filter((entry) => matches(entry, query)),
    responsibilities: responsibilities.filter((entry) => matches(entry, query)),
    conflicts: conflicts.filter((entry) => matches(entry, query)),
  };

  const overlap = conflicts.length
    ? `${conflicts.length} ${conflicts.length === 1 ? "responsibility is" : "responsibilities are"} claimed by more than one repository.`
    : "No responsibility is claimed by two repositories.";
  byId("conclusion").textContent =
    `${declared.length} of ${all.length} repositories describe their role. ${overlap}`;

  renderWarnings(snapshot.source?.warnings ?? []);
  renderConflicts(found.conflicts);
  renderRepositories(found.declared, query);
  renderResponsibilities(found.responsibilities, query);
  renderUndeclared(found.undeclared, query);
  byId("responsibility-count").textContent = plural(
    found.responsibilities.length,
    "responsibility",
    "responsibilities",
  );
  byId("undeclared-count").textContent = plural(
    found.undeclared.length,
    "repository",
    "repositories",
  );
  for (const details of document.querySelectorAll("main details")) {
    details.open = Boolean(query);
  }

  const generated = snapshot.generatedAt
    ? new Date(snapshot.generatedAt).toLocaleString("en", {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "an unknown time";
  const shown = found.declared.length + found.undeclared.length;
  status.dataset.state = "";
  status.textContent = query
    ? `${shown} of ${all.length} repositories and ${found.responsibilities.length} of ${responsibilities.length} responsibilities match. Data from ${generated}.`
    : `${all.length} repositories, ${responsibilities.length} responsibilities. Data from ${generated}.`;
}

function isDeclared({ metadata, authority }) {
  return Boolean(metadata || authority?.owns?.length || authority?.adapts?.length);
}

function matches(value, query) {
  return !query || JSON.stringify(value).toLowerCase().includes(query);
}

function usersOf(capability) {
  return (snapshot.graph?.adapterEdges ?? [])
    .filter((edge) => edge.capability === capability)
    .map((edge) => edge.repository);
}

// Every repository here has the same owner, so the owner's name only adds noise.
function shortName(id) {
  const prefix = `${snapshot.owner ?? "moritzbrantner"}/`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function renderWarnings(entries) {
  byId("warnings-section").hidden = entries.length === 0;
  byId("warnings").replaceChildren(
    ...entries.map((entry) =>
      problem(
        "Not read",
        [entry.repository, entry.path].filter(Boolean).join(" · ") || "Collection",
        entry.message,
      ),
    ),
  );
}

function renderConflicts(entries) {
  byId("conflicts-section").hidden = entries.length === 0;
  byId("conflicts").replaceChildren(
    ...entries.map((entry) =>
      problem(
        "More than one owner",
        entry.capability,
        entry.repositories.map(shortName).join(", "),
      ),
    ),
  );
}

function renderRepositories(entries, query) {
  showEmpty("repositories", entries, query, "No repository describes its role yet.");
  byId("repositories").replaceChildren(
    ...entries.map((repository) => {
      const metadata = repository.metadata ?? {};
      const authority = repository.authority ?? {};
      const row = document.createElement("tr");
      const name = document.createElement("th");
      name.scope = "row";
      name.append(repositoryLink(repository));
      const summary = metadata.summary ?? repository.github?.description;
      if (summary) {
        name.append(element("p", summary, "muted"));
      }
      row.append(
        name,
        cell([metadata.kind, metadata.status].filter(Boolean).join(", ") || "Not stated", "Kind"),
        listCell((metadata.dependsOn ?? []).map(shortName), "Builds on", "Nothing named"),
        listCell(authority.owns ?? [], "Responsible for", "Nothing named"),
        listCell(authority.adapts ?? [], "Uses from others", "Nothing named"),
      );
      return row;
    }),
  );
}

function renderResponsibilities(entries, query) {
  showEmpty("capabilities", entries, query, "No responsibilities have been declared.");
  byId("capabilities").replaceChildren(
    ...entries.map(({ name, owners, users }) => {
      const row = document.createElement("tr");
      const heading = element("th", name);
      heading.scope = "row";
      row.append(
        heading,
        listCell(owners.map(shortName), "Owner", "No owner named"),
        listCell(users.map(shortName), "Used by", "No other repository"),
      );
      return row;
    }),
  );
}

function renderUndeclared(entries, query) {
  showEmpty("undeclared", entries, query, "Every repository describes its role.");
  byId("undeclared").replaceChildren(
    ...entries.map((repository) => {
      const item = document.createElement("li");
      item.append(repositoryLink(repository));
      if (repository.github?.description) {
        item.append(element("span", repository.github.description, "muted"));
      }
      return item;
    }),
  );
}

function showEmpty(id, entries, query, message) {
  const table = byId(id).closest(".table-scroll");
  if (table) {
    table.hidden = entries.length === 0;
  }
  const empty = byId(`${id}-empty`);
  empty.hidden = entries.length > 0;
  empty.textContent = query ? `Nothing here matches “${filter.value.trim()}”.` : message;
}

function repositoryLink(repository) {
  const name = shortName(repository.id);
  if (!repository.github?.htmlUrl) {
    return document.createTextNode(name);
  }
  const link = element("a", name);
  link.href = repository.github.htmlUrl;
  return link;
}

function problem(label, title, text) {
  const article = element("article", null, "finding finding-medium");
  article.append(element("div", label, "finding-label"), element("h3", title), element("p", text));
  return article;
}

function listCell(values, label, none) {
  if (values.length === 0) {
    return cell(none, label, "muted none");
  }
  const node = cell(null, label);
  const list = document.createElement("ul");
  list.append(...values.map((value) => element("li", value)));
  node.append(list);
  return node;
}

function cell(text, label, className) {
  const node = element("td", text, className);
  node.dataset.label = label;
  return node;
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
