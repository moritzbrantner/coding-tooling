import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { conventionRegistryCommand } from "../src/convention-registry.ts";
import { isolateConventions } from "./convention-fixture.ts";

const conventions = isolateConventions();

function workspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(full.slice(0, full.lastIndexOf("/")), { recursive: true });
  writeFileSync(full, content);
}

function registry(): string {
  const root = workspace("convention-registry-");
  write(root, "README.md", "# Conventions\n");
  write(root, "principles/README.md", "## PRINCIPLE-001 — Be explicit\n");
  write(root, "conventions/testing/README.md", "## TEST-001 — Test narrowly\n");
  write(root, "technologies/typescript/README.md", "## TS-001 — TypeScript rule\n");
  write(root, "technologies/typescript/react/README.md", "## REACT-001 — React rule\n");
  write(
    root,
    "registry/registry.json",
    `${JSON.stringify(
      {
        schemaVersion: 1,
        modules: {
          base: { sources: ["principles", "conventions"], dependencies: [] },
          typescript: {
            sources: ["technologies/typescript/README.md"],
            dependencies: ["base"],
          },
          react: {
            sources: ["technologies/typescript/react/README.md"],
            dependencies: ["typescript"],
          },
        },
        profiles: { "react-app": ["react"] },
      },
      null,
      2,
    )}\n`,
  );
  return root;
}

describe("installed convention registry", () => {
  test("resolves selected modules with their dependencies", () => {
    const source = registry();
    const target = workspace("convention-consumer-");
    try {
      const init = conventions.init(["react"], {
        root: target,
        conventionsRoot: source,
      });
      expect(init.status).toBe("passed");

      const manifest = JSON.parse(readFileSync(join(target, "conventions.json"), "utf8"));
      expect(manifest.modules).toEqual(["react"]);

      const check = conventionRegistryCommand("check", [], { root: target });
      expect(check.status).toBe("passed");
      expect(check.data.requestedModules).toEqual(["react"]);
      expect(check.data.resolvedModules).toEqual(["base", "typescript", "react"]);
      expect(readFileSync(String(check.data.index), "utf8")).toContain("### react");
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("initializes an empty selection that passes the check", () => {
    const source = registry();
    const target = workspace("convention-consumer-");
    try {
      expect(conventions.init([], { root: target, conventionsRoot: source }).status).toBe("passed");
      expect(conventionRegistryCommand("check", [], { root: target }).status).toBe("passed");
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("supports profile-based installation", () => {
    const source = registry();
    const target = workspace("convention-consumer-");
    try {
      const result = conventions.init([], {
        root: target,
        conventionsRoot: source,
        profile: "react-app",
      });
      expect(result.status).toBe("passed");
      const manifest = JSON.parse(readFileSync(join(target, "conventions.json"), "utf8"));
      expect(manifest.modules).toEqual(["react"]);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("rerunning init is an offline no-op after initialization", () => {
    const source = registry();
    const target = workspace("convention-consumer-");
    try {
      conventions.init(["react"], { root: target, conventionsRoot: source });
      rmSync(source, { recursive: true, force: true });

      const second = conventionRegistryCommand("init", [], { root: target });
      expect(second.status).toBe("passed");
      expect(second.data.unchanged).toBe(true);
      expect(second.data.modules).toEqual(["react"]);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("does not persist an init manifest when snapshot construction fails", () => {
    const source = registry();
    const target = workspace("convention-consumer-");
    try {
      const manifestPath = join(source, "registry/registry.json");
      const registryManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      registryManifest.modules.react.sources = ["missing.md"];
      writeFileSync(manifestPath, `${JSON.stringify(registryManifest, null, 2)}\n`);

      const result = conventions.init(["react"], {
        root: target,
        conventionsRoot: source,
      });
      expect(result.status).toBe("error");
      expect(existsSync(join(target, "conventions.json"))).toBe(false);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("rejects registry module names that can escape the managed directory", () => {
    const source = registry();
    const target = workspace("convention-consumer-");
    try {
      const manifestPath = join(source, "registry/registry.json");
      const registryManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      registryManifest.modules["../.."] = {
        sources: ["README.md"],
        dependencies: [],
      };
      writeFileSync(manifestPath, `${JSON.stringify(registryManifest, null, 2)}\n`);

      const result = conventions.init(["../.."], {
        root: target,
        conventionsRoot: source,
      });
      expect(result.status).toBe("error");
      expect(existsSync(join(target, "README.md"))).toBe(false);
      expect(existsSync(join(target, "conventions.json"))).toBe(false);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("rejects direct registry symlinks that resolve outside the source checkout", () => {
    const source = registry();
    const target = workspace("convention-consumer-");
    const external = workspace("convention-secret-");
    try {
      const secret = join(external, "secret.md");
      writeFileSync(secret, "do-not-copy\n");
      symlinkSync(secret, join(source, "leak.md"));

      const manifestPath = join(source, "registry/registry.json");
      const registryManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      registryManifest.modules.leak = { sources: ["leak.md"], dependencies: [] };
      writeFileSync(manifestPath, `${JSON.stringify(registryManifest, null, 2)}\n`);

      const result = conventions.init(["leak"], {
        root: target,
        conventionsRoot: source,
      });
      expect(result.status).toBe("error");
      expect(existsSync(join(target, "conventions.json"))).toBe(false);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  });

  test("rejects malformed consumer manifests", () => {
    const target = workspace("convention-consumer-");
    try {
      writeFileSync(
        join(target, "conventions.json"),
        `${JSON.stringify({ schemaVersion: 1, registry: "coding-agent-conventions", modules: null })}\n`,
      );

      const result = conventionRegistryCommand("check", [], { root: target });
      expect(result.status).toBe("failed");
      expect(result.diagnostics[0]?.code).toBe("conventions-manifest-missing");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});
