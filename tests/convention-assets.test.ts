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

import { conventionInstallRoot, conventionRegistryCommand } from "../src/convention-registry.ts";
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

function registry(asset = "technologies/typescript/.toolrc.json"): string {
  const root = workspace("convention-assets-source-");
  write(root, "README.md", "# Conventions\n");
  write(root, "principles/README.md", "## PRINCIPLE-001 — Be explicit\n");
  write(root, "conventions/README.md", "# General conventions\n");
  write(root, "technologies/typescript/README.md", "## TS-001 — TypeScript rule\n");
  write(root, asset, `${JSON.stringify({ enabled: true }, null, 2)}\n`);
  write(
    root,
    "registry/registry.json",
    `${JSON.stringify(
      {
        schemaVersion: 1,
        modules: {
          base: { sources: ["principles/README.md"], dependencies: [] },
          typescript: {
            sources: ["technologies/typescript/README.md"],
            assets: [asset],
            dependencies: ["base"],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  return root;
}

describe("convention companion assets", () => {
  test("installs explicit dotfile assets and follows upstream asset changes", () => {
    const source = registry();
    const target = workspace("convention-assets-target-");
    try {
      const result = conventions.init(["typescript"], {
        root: target,
        conventionsRoot: source,
      });
      expect(result.status).toBe("passed");
      const path = "modules/typescript/technologies/typescript/.toolrc.json";
      expect(readFileSync(join(conventionInstallRoot(target)!, path), "utf8")).toContain(
        '"enabled": true',
      );
      expect(conventionRegistryCommand("check", [], { root: target }).status).toBe("passed");

      write(source, "technologies/typescript/.toolrc.json", '{"enabled":false}\n');
      expect(readFileSync(join(conventionInstallRoot(target)!, path), "utf8")).toBe(
        '{"enabled":false}\n',
      );
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("fails clearly when a declared asset is missing", () => {
    const source = registry();
    const target = workspace("convention-assets-target-");
    try {
      rmSync(join(source, "technologies/typescript/.toolrc.json"));
      const result = conventions.init(["typescript"], {
        root: target,
        conventionsRoot: source,
      });
      expect(result.status).toBe("error");
      expect(result.diagnostics[0]?.message).toContain("Convention asset does not exist");
      expect(existsSync(join(target, "conventions.json"))).toBe(false);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("rejects asset symlinks that escape the convention repository", () => {
    const source = registry();
    const target = workspace("convention-assets-target-");
    const external = workspace("convention-assets-external-");
    try {
      const asset = join(source, "technologies/typescript/.toolrc.json");
      rmSync(asset);
      const secret = join(external, "secret.json");
      writeFileSync(secret, '{"secret":true}\n');
      symlinkSync(secret, asset);
      const result = conventions.init(["typescript"], {
        root: target,
        conventionsRoot: source,
      });
      expect(result.status).toBe("error");
      expect(result.diagnostics[0]?.message).toContain("escapes registry root");
      expect(existsSync(join(target, "conventions.json"))).toBe(false);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  });
});
