// Keeps recent results in this browser so a reload, or a visit while GitHub refuses requests,
// still shows something.

const PREFIX = "coding-tooling:result:v1:";

function key(kind, name) {
  return `${PREFIX}${kind}:${name.toLowerCase()}`;
}

export function createSavedResults(storage, options = {}) {
  const limit = options.limit ?? 8;
  const now = options.now ?? (() => new Date());

  function entries(kind) {
    const found = [];
    try {
      for (let index = 0; index < storage.length; index += 1) {
        const storageKey = storage.key(index);
        if (storageKey?.startsWith(`${PREFIX}${kind}:`)) {
          const entry = parse(storage.getItem(storageKey));
          if (entry) {
            found.push({ storageKey, ...entry });
          }
        }
      }
    } catch {
      return [];
    }
    return found.toSorted((left, right) => right.savedAt.localeCompare(left.savedAt));
  }

  function read(kind, name) {
    try {
      return parse(storage.getItem(key(kind, name)));
    } catch {
      return null;
    }
  }

  function save(kind, name, value) {
    const storageKey = key(kind, name);
    const text = JSON.stringify({ name, savedAt: now().toISOString(), value });
    const older = entries(kind).filter((entry) => entry.storageKey !== storageKey);
    try {
      for (const entry of older.splice(limit - 1)) {
        storage.removeItem(entry.storageKey);
      }
    } catch {
      return false;
    }
    while (true) {
      try {
        storage.setItem(storageKey, text);
        return true;
      } catch {
        // The browser's storage is full or blocked: drop the oldest result and try again.
        const oldest = older.pop();
        if (!oldest) {
          return false;
        }
        storage.removeItem(oldest.storageKey);
      }
    }
  }

  return { entries, read, save };
}

function parse(text) {
  if (!text) {
    return null;
  }
  try {
    const entry = JSON.parse(text);
    return typeof entry?.savedAt === "string" && typeof entry.name === "string" && entry.value
      ? { name: entry.name, savedAt: entry.savedAt, value: entry.value }
      : null;
  } catch {
    return null;
  }
}
