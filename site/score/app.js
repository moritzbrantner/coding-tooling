import { plural, shortDate } from "../plain-language.js";
import {
  changeDrivers,
  chartSegments,
  diagnosticText,
  latestEntry,
  normalizeHistory,
  scoreDelta,
  shortCommit,
  shortFingerprint,
  verificationEvidence,
} from "./model.js";

const REPOSITORY_URL = "https://github.com/moritzbrantner/coding-tooling";
const HISTORY_URL =
  "https://raw.githubusercontent.com/moritzbrantner/coding-tooling/score-history/history.json";
const CHART_COMMITS = 60;
const CHART_HEIGHT = 240;
const CHART_PADDING = 34;

const byId = (id) => document.querySelector(`#${id}`);
const status = byId("status");
const chart = byId("score-chart");

function scoreText(value) {
  return value === null || value === undefined ? "—" : String(value);
}

function words(value) {
  return String(value ?? "not known").replaceAll("-", " ");
}

function signed(value) {
  if (value === null || value === undefined) {
    return "—";
  }
  if (value === 0) {
    return "No change";
  }
  return `${value > 0 ? "+" : "−"}${Math.abs(value)}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function conclusion(entries, entry) {
  const recent = entries.slice(-CHART_COMMITS).filter((item) => item.score !== null);
  const current =
    entry.score === null
      ? "The latest commit could not be scored."
      : `The latest commit scores ${entry.score} of 100.`;
  if (recent.length < 2) {
    return current;
  }
  const lowest = recent.reduce((low, item) => (item.score < low.score ? item : low));
  const highest = Math.max(...recent.map((item) => item.score));
  const range =
    lowest.score === highest
      ? `All of the last ${recent.length} scores are ${highest}.`
      : `The lowest of the last ${recent.length} scores is ${lowest.score}, on ${shortDate(lowest.timestamp)}.`;
  return `${current} ${range}`;
}

function renderChart(entries) {
  const width = Math.max(280, Math.round(chart.clientWidth));
  chart.setAttribute("viewBox", `0 0 ${width} ${CHART_HEIGHT}`);
  const recent = entries.slice(-CHART_COMMITS);
  const segments = chartSegments(recent, width, CHART_HEIGHT, CHART_PADDING);
  const points = segments.flat();
  if (points.length === 0) {
    chart.innerHTML = `<text x="${width / 2}" y="120" text-anchor="middle">No scored commits yet</text>`;
    return;
  }

  const right = width - CHART_PADDING;
  const bottom = CHART_HEIGHT - CHART_PADDING;
  const guideLines = [0, 25, 50, 75, 100]
    .map((score) => {
      const y = CHART_PADDING + ((100 - score) / 100) * (bottom - CHART_PADDING);
      return `<line x1="${CHART_PADDING}" y1="${y}" x2="${right}" y2="${y}"/><text x="${CHART_PADDING - 10}" y="${y + 4}" text-anchor="end">${score}</text>`;
    })
    .join("");
  const dates = `<text x="${CHART_PADDING}" y="${CHART_HEIGHT - 8}">${shortDate(points[0].timestamp)}</text><text x="${right}" y="${CHART_HEIGHT - 8}" text-anchor="end">${shortDate(points.at(-1).timestamp)}</text>`;
  const lines = segments
    .filter((segment) => segment.length > 1)
    .map(
      (segment) =>
        `<polyline class="series" points="${segment.map((point) => `${point.x},${point.y}`).join(" ")}"/>`,
    )
    .join("");
  const dots = points
    .map((point) => {
      const label = `${shortDate(point.timestamp)}, commit ${shortCommit(point.commit)}: ${point.score} of 100. Checks: ${verificationEvidence(point)}`;
      return `<circle cx="${point.x}" cy="${point.y}" r="${width < 500 ? 2.5 : 4}"><title>${escapeHtml(label)}</title></circle>`;
    })
    .join("");
  chart.innerHTML = `<g class="guide">${guideLines}${dates}</g>${lines}${dots}`;
}

function renderCategories(entry) {
  const values = Object.entries(entry.categories ?? {}).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  byId("categories").innerHTML = values.length
    ? values
        .map(
          ([name, score]) => `
            <div class="category-row">
              <span>${escapeHtml(words(name))}</span>
              <strong>${scoreText(score)}</strong>
              <div class="meter"><span style="width:${score ?? 0}%"></span></div>
            </div>`,
        )
        .join("")
    : '<p class="empty">The latest commit has no scores by area.</p>';
}

function driverDetail(driver) {
  if (driver.kind !== "audit") {
    return "";
  }
  const details = [];
  if (driver.failedSubjectsDelta) {
    details.push(`${signed(driver.failedSubjectsDelta)} failed places`);
  }
  if (driver.activeFindingsDelta) {
    details.push(`${signed(driver.activeFindingsDelta)} open problems`);
  }
  return details.length ? `<small>${escapeHtml(details.join(" · "))}</small>` : "";
}

function renderChanges(entry) {
  const drivers = changeDrivers(entry);
  byId("change-drivers").innerHTML = drivers.length
    ? drivers
        .map(
          (driver) => `
        <div class="change-row">
          <div>
            <strong>${escapeHtml(driver.label)}</strong>
            ${driverDetail(driver)}
          </div>
          ${driver.delta === null ? "" : `<span>${signed(driver.delta)}</span>`}
        </div>`,
        )
        .join("")
    : '<p class="empty">Nothing that affects the score.</p>';
}

function renderAudits(entry) {
  const audits = entry.audits ?? [];
  const scored = audits.filter((audit) => Number.isFinite(audit.score));
  const failing = scored.filter((audit) => audit.score < 100).length;
  byId("audit-summary").textContent = audits.length
    ? `${scored.length} of ${plural(audits.length, "rule")} found something to check in the latest commit. ${failing ? `${failing} of them did not fully pass.` : "All of them passed."}`
    : "The latest commit has no rule results.";
  byId("audit-body").innerHTML = audits
    .toSorted((left, right) => Number(right.score !== null) - Number(left.score !== null))
    .map(
      (audit) => `
        <tr>
          <th scope="row">${escapeHtml(audit.description ?? words(audit.id))}<br /><code>${escapeHtml(audit.id)}</code></th>
          <td data-label="Area">${escapeHtml(words(audit.category))}</td>
          <td data-label="Score">${audit.coverageStatus === "not-applicable" ? "Does not apply" : scoreText(audit.score)}</td>
          <td data-label="Places looked at">${scoreText(audit.subjects)}</td>
          <td data-label="Failed">${scoreText(audit.failedSubjects)}</td>
          <td data-label="Open problems">${audit.activeFindings ?? 0}</td>
        </tr>`,
    )
    .join("");
}

function checksText(entry) {
  return verificationEvidence(entry).replace(/^passed · /, "");
}

function renderTable(entries) {
  byId("history-body").innerHTML = entries
    .slice(-20)
    .toReversed()
    .map((entry) => {
      const diagnostics = diagnosticText(entry);
      return `
        <tr>
          <th scope="row"><a href="${REPOSITORY_URL}/commit/${encodeURIComponent(entry.commit)}">${escapeHtml(shortCommit(entry.commit))}</a></th>
          <td data-label="Date">${shortDate(entry.timestamp)}</td>
          <td data-label="Score"><strong>${scoreText(entry.score)}</strong></td>
          <td data-label="Change">${entry.change?.comparable ? signed(entry.change.scoreDelta) : "Not comparable"}</td>
          <td data-label="Checks">${escapeHtml(checksText(entry))}${diagnostics ? `<br /><small>${escapeHtml(diagnostics)}</small>` : ""}</td>
          <td data-label="Rules version"><code>${escapeHtml(shortFingerprint(entry.definitionFingerprint))}</code></td>
        </tr>`;
    })
    .join("");
}

function renderLatest(history, entry) {
  byId("conclusion").textContent = conclusion(history.entries, entry);
  byId("latest-score").textContent = scoreText(entry.score);
  byId("latest-rating").textContent =
    entry.completeness === "complete"
      ? `Rated ${words(entry.rating)}.`
      : `Rated ${words(entry.rating)}. Some rules could not be judged.`;
  const change = scoreDelta(history.entries);
  byId("score-delta").textContent = change === 0 ? "0" : signed(change);
  byId("score-delta-label").textContent = entry.change?.comparable
    ? "Change from the commit before"
    : "Cannot be compared with the commit before";
  byId("structural-score").textContent = scoreText(entry.structuralScore);
  byId("verification-score").textContent = scoreText(entry.verificationScore);
  byId("definition-fingerprint").textContent = shortFingerprint(entry.definitionFingerprint);
  byId("definition-fingerprint").title = entry.definitionFingerprint ?? "";
  byId("score-profile").textContent = entry.scoreProfileVersion ?? "not known";
  const commit = byId("latest-commit");
  commit.textContent = shortCommit(entry.commit);
  commit.href = `${REPOSITORY_URL}/commit/${entry.commit}`;
}

async function load() {
  try {
    const response = await fetch(`${HISTORY_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`GitHub answered with status ${response.status}`);
    }
    const history = normalizeHistory(await response.json());
    const entry = latestEntry(history);
    if (!entry) {
      status.textContent = "No commit has been scored yet.";
      return;
    }
    renderLatest(history, entry);
    renderChart(history.entries);
    window.addEventListener("resize", () => renderChart(history.entries));
    renderCategories(entry);
    renderChanges(entry);
    renderAudits(entry);
    renderTable(history.entries);

    const counted = `${plural(history.entries.length, "scored commit")}, the latest from ${shortDate(entry.timestamp)}.`;
    status.textContent =
      entry.score === null
        ? `${counted} Why there is no score: ${diagnosticText(entry) || verificationEvidence(entry)}`
        : counted;
  } catch (error) {
    status.dataset.state = "error";
    const reason = error instanceof Error ? error.message : String(error);
    status.textContent = `The scores could not be loaded. Reload the page to try again. (${reason})`;
  }
}

load().catch((error) => console.error(error));
