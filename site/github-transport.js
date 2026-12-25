// Reads GitHub for a visitor who is not signed in.
//
// api.github.com allows 60 anonymous requests an hour for one network, and one analysis can need
// more than 100 file reads. File contents at a known revision are therefore read from
// raw.githubusercontent.com, which does not count against that limit. The analyzer sees the same
// API responses either way.

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const EXACT_REVISION = /^[0-9a-f]{40}$/i;

export function createGithubTransport(options = {}) {
  const fetchImpl = options.fetchImpl ?? ((...request) => fetch(...request));
  const onProgress = options.onProgress ?? (() => {});
  const blobSources = new Map();
  const state = { apiRequests: 0, filesRead: 0, limited: false, remaining: null, resetAt: null };

  async function apiFetch(url, init) {
    if (state.limited) {
      return new Response("{}", { status: 403 });
    }
    state.apiRequests += 1;
    const response = await fetchImpl(url, init);
    recordLimit(state, response);
    return response;
  }

  async function rawFile(source, signal) {
    const path = source.path.split("/").map(encodeURIComponent).join("/");
    try {
      return await fetchImpl(
        `${RAW}/${source.repository}/${encodeURIComponent(source.ref)}/${path}`,
        { signal },
      );
    } catch (error) {
      if (error?.name === "AbortError") {
        throw error;
      }
      return null;
    }
  }

  async function transportFetch(url, init = {}) {
    const route = apiRoute(url);
    if (route?.kind === "tree") {
      onProgress({ stage: "listing", filesRead: state.filesRead });
      const response = await apiFetch(url, init);
      if (response.ok && EXACT_REVISION.test(route.ref)) {
        rememberBlobs(blobSources, route, await response.clone().json());
      }
      return response;
    }

    const source =
      route?.kind === "blob" ? blobSources.get(`${route.repository}:${route.sha}`) : route;
    if (source?.path) {
      const raw = await rawFile(source, init.signal);
      if (raw?.ok) {
        state.filesRead += 1;
        onProgress({ stage: "files", filesRead: state.filesRead });
        return Response.json({
          type: "file",
          encoding: "base64",
          content: base64(new Uint8Array(await raw.arrayBuffer())),
        });
      }
      if (raw?.status === 404 && route.kind === "contents") {
        return new Response("{}", { status: 404 });
      }
    }
    return apiFetch(url, init);
  }

  return { fetch: transportFetch, state };
}

function apiRoute(url) {
  if (!url.startsWith(`${API}/repos/`)) {
    return null;
  }
  const parsed = new URL(url);
  const [, , owner, name, area, ...rest] = parsed.pathname.split("/").map(decodeURIComponent);
  const repository = `${owner}/${name}`;
  if (area === "git" && rest[0] === "trees") {
    return { kind: "tree", repository, ref: rest.slice(1).join("/") };
  }
  if (area === "git" && rest[0] === "blobs") {
    return { kind: "blob", repository, sha: rest[1] };
  }
  const ref = parsed.searchParams.get("ref");
  return area === "contents" && ref
    ? { kind: "contents", repository, ref, path: rest.join("/") }
    : null;
}

function rememberBlobs(blobSources, route, tree) {
  for (const entry of tree?.tree ?? []) {
    // A symlink's blob holds the link target; leave those to the API.
    if (entry.type === "blob" && entry.mode !== "120000") {
      blobSources.set(`${route.repository}:${entry.sha}`, {
        repository: route.repository,
        ref: route.ref,
        path: entry.path,
      });
    }
  }
}

function recordLimit(state, response) {
  const remaining = headerNumber(response, "x-ratelimit-remaining");
  const reset = headerNumber(response, "x-ratelimit-reset");
  if (remaining !== null) {
    state.remaining = remaining;
  }
  if (reset !== null) {
    state.resetAt = new Date(reset * 1000).toISOString();
  }
  // GitHub also answers 403 for things a visitor may not read; those still leave requests over.
  const refused = response.status === 429 || (response.status === 403 && !(remaining > 0));
  if (refused) {
    const retryAfter = headerNumber(response, "retry-after");
    state.limited = true;
    if (retryAfter !== null) {
      state.resetAt = new Date(Date.now() + retryAfter * 1000).toISOString();
    }
  }
}

function headerNumber(response, name) {
  const value = response.headers.get(name);
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
}

function base64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
