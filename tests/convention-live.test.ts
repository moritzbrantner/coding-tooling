import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  installedEnforcementRuleIds,
  conventionRequiredCapabilities,
} from "../src/convention-enforcement.ts";
import {
  conventionInstallRoot,
  conventionRegistryCommand,
  usesLiveConventions,
} from "../src/convention-registry.ts";
import { foundationAudit } from "../src/foundation-audit.ts";

const saved = {
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  HOME: process.env.HOME,
  CODING_AGENT_CONVENTIONS_ROOT: process.env.CODING_AGENT_CONVENTIONS_ROOT,
};
let workspace: string;
let source: string;
let target: string;

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function enforcement(tiers: string[]): string {
  return JSON.stringify({
    schemaVersion: 1,
    ruleId: "BASE-001",
    enforcement: { kind: "capability", capability: "typecheck", tiers },
  });
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "convention-live-"));
  source = join(workspace, "source");
  target = join(workspace, "nested", "target");
  write(source, "README.md", "# Conventions\n");
  write(source, "principles/README.md", "## BASE-001 — Be explicit\n\n- State it.\n");
  write(source, "conventions/README.md", "# General conventions\n");
  write(source, "technologies/README.md", "## EXTRA-001 — Extra rule\n");
  write(source, "principles/BASE-001.json", enforcement(["quick"]));
  write(
    source,
    "registry/registry.json",
    JSON.stringify({
      schemaVersion: 1,
      modules: {
        base: { sources: ["principles/README.md"], assets: ["principles/BASE-001.json"] },
        extra: { sources: ["technologies/README.md"], dependencies: ["base"] },
      },
    }),
  );
  write(
    target,
    "conventions.json",
    JSON.stringify({ schemaVersion: 1, registry: "coding-agent-conventions", modules: ["base"] }),
  );
  process.env.HOME = join(workspace, "home");
  process.env.XDG_CONFIG_HOME = join(workspace, "config");
  process.env.XDG_CACHE_HOME = join(workspace, "cache");
  process.env.CODING_AGENT_CONVENTIONS_ROOT = source;
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  rmSync(workspace, { recursive: true, force: true });
});

describe("live convention consumers", () => {
  test("enforce the current source without writing to the repository", () => {
    expect(usesLiveConventions(target)).toBe(true);
    expect(installedEnforcementRuleIds(target)).toEqual(["BASE-001"]);
    expect(conventionRequiredCapabilities(target, "quick")).toEqual(["typecheck"]);
    expect(readdirSync(target)).toEqual(["conventions.json"]);

    const first = conventionInstallRoot(target);
    expect(conventionInstallRoot(target)).toBe(first);

    write(source, "principles/BASE-001.json", enforcement(["full"]));
    expect(conventionInstallRoot(target)).not.toBe(first);
    expect(conventionRequiredCapabilities(target, "quick")).toEqual([]);
    expect(conventionRequiredCapabilities(target, "full")).toEqual(["typecheck"]);
  });

  test("report an error instead of skipping rules when the source is unavailable", () => {
    delete process.env.CODING_AGENT_CONVENTIONS_ROOT;
    expect(() => installedEnforcementRuleIds(target)).toThrow(
      "coding-agent-conventions is unavailable",
    );
    expect(conventionRegistryCommand("check", [], { root: target }).status).toBe("error");
  });

  test("init records the selection and writes no copy", () => {
    rmSync(join(target, "conventions.json"));
    const init = conventionRegistryCommand("init", ["extra"], { root: target });
    expect(init).toMatchObject({
      status: "passed",
      data: { modules: ["extra"], resolvedModules: ["base", "extra"], changed: true },
    });
    expect(readdirSync(target)).toEqual(["conventions.json"]);
    expect(usesLiveConventions(target)).toBe(true);
  });

  test("check, add, diff and update keep the repository free of copies", () => {
    const check = conventionRegistryCommand("check", [], { root: target });
    expect(check).toMatchObject({ status: "passed", data: { live: true } });
    expect(readFileSync(String(check.data.index), "utf8")).toContain("BASE-001");

    expect(conventionRegistryCommand("add", ["extra"], { root: target }).status).toBe("passed");
    expect(JSON.parse(readFileSync(join(target, "conventions.json"), "utf8")).modules).toContain(
      "extra",
    );
    expect(conventionRegistryCommand("diff", [], { root: target }).data.updateAvailable).toBe(
      false,
    );
    expect(conventionRegistryCommand("update", [], { root: target }).data.changed).toBe(false);
    expect(readdirSync(target)).toEqual(["conventions.json"]);
  });

  test("are not reported as a partial installation, but a missing half of a copy still is", () => {
    const conventions = () =>
      (
        foundationAudit(target).data.components as Record<
          string,
          { status: string; diagnostics: { code?: string }[] }
        >
      ).conventions!;
    expect(conventions().diagnostics.map((item) => item.code)).not.toContain(
      "foundation-conventions-partial",
    );

    write(target, ".conventions/index.md", "# Copy\n");
    expect(usesLiveConventions(target)).toBe(false);
    expect(conventions().diagnostics.map((item) => item.code)).toContain(
      "foundation-conventions-partial",
    );
    expect(existsSync(join(target, "conventions.lock.json"))).toBe(false);
  });
});
