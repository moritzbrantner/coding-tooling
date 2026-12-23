import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { canonicalEnvironmentScript } from "../src/environment-script.ts";
import { foundationAudit } from "../src/foundation-audit.ts";
import { isolateConventions } from "./convention-fixture.ts";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function repository(
  devDependencies?: Record<string, string>,
  lintScript: string | null = "bunx oxlint@1.81.0 .",
  configureLint = true,
  includeTs005Configuration = true,
): string {
  const root = mkdtempSync(join(tmpdir(), "coding-tooling-foundation-convention-tooling-"));
  writeJson(join(root, "package.json"), {
    name: "rect-like-fixture",
    packageManager: "bun@1.4.0",
    scripts: lintScript ? { lint: lintScript } : {},
    ...(devDependencies ? { devDependencies } : {}),
  });
  writeFileSync(join(root, "bun.lock"), "fixture\n");
  writeFileSync(join(root, "tsconfig.json"), "{}\n");
  installEnvironment(root);
  installTooling(root, configureLint);
  installTypeScriptConventions(root, includeTs005Configuration);
  installRenovate(root);
  return root;
}

function installEnvironment(root: string): void {
  writeFileSync(
    join(root, ".repository-environment.toml"),
    'schema_version = 1\ntrack = "latest-stable"\n',
  );
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "scripts", "codex-environment.sh"), canonicalEnvironmentScript());
}

function installTooling(root: string, configureLint: boolean): void {
  writeJson(join(root, ".coding-tooling.json"), {
    schemaVersion: 1,
    profile: "repository-foundation-v1",
    requiredCapabilities: configureLint ? ["lint"] : [],
    ...(configureLint
      ? {
          capabilityCommands: {
            ".": {
              lint: ["bun", "run", "lint"],
            },
          },
        }
      : {}),
  });
}

const conventions = isolateConventions();

function installTypeScriptConventions(root: string, includeTs005Configuration: boolean): void {
  const source = mkdtempSync(join(tmpdir(), "foundation-convention-source-"));
  const rules = {
    "TS-003": {
      rules: { "typescript/consistent-type-definitions": ["error", "type"] },
    },
    "TS-005": {
      options: { typeAware: true },
      rules: { "typescript/switch-exhaustiveness-check": "error" },
    },
  };
  for (const directory of ["principles", "conventions", "technologies/typescript"]) {
    mkdirSync(join(source, directory), { recursive: true });
  }
  writeFileSync(join(source, "README.md"), "# Conventions\n");
  writeFileSync(
    join(source, "technologies/typescript/README.md"),
    "## TS-003 — Prefer type\n\n## TS-005 — Exhaustive switches\n",
  );
  for (const [ruleId, config] of Object.entries(rules)) {
    const path = join(source, "technologies/typescript", ruleId);
    writeJson(`${path}.json`, {
      schemaVersion: 1,
      ruleId,
      enforcement: { kind: "oxlint", technologies: ["typescript"], config },
    });
    writeJson(`${path}.oxlint.json`, { rules: config.rules });
  }
  const configured = includeTs005Configuration ? ["TS-003", "TS-005"] : ["TS-003"];
  writeJson(join(source, "registry/registry.json"), {
    schemaVersion: 1,
    modules: {
      typescript: {
        sources: ["technologies/typescript/README.md"],
        assets: [
          "technologies/typescript/TS-003.json",
          "technologies/typescript/TS-005.json",
          ...configured.map((rule) => `technologies/typescript/${rule}.oxlint.json`),
        ],
        configurations: configured.map((rule) => ({
          rule,
          path: `technologies/typescript/${rule}.oxlint.json`,
          tool: "oxlint",
          capability: "lint",
        })),
      },
    },
  });
  conventions.use(source);
  writeJson(join(root, "conventions.json"), {
    schemaVersion: 1,
    registry: "coding-agent-conventions",
    modules: ["typescript"],
  });
}

function installRenovate(root: string): void {
  writeJson(join(root, "renovate.json"), {
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    extends: ["github>moritzbrantner/coding-agent-conventions"],
  });
}

type ExecutableTooling = {
  status: string;
  requiredExecutables: Array<{
    name: string;
    status: string;
    rules: string[];
    declarations: Array<{ path: string; section: string; version: string }>;
  }>;
};

function executableTooling(result: ReturnType<typeof foundationAudit>): ExecutableTooling {
  const components = result.data.components as Record<
    string,
    { status: string; executableTooling?: ExecutableTooling }
  >;
  return components.conventions!.executableTooling!;
}

describe("foundation convention executable tooling", () => {
  test("does not treat versioned bunx scripts as declared convention executables", () => {
    const result = foundationAudit(repository());
    const tooling = executableTooling(result);

    expect(result.status).toBe("failed");
    expect(tooling.status).toBe("missing");
    expect(tooling.requiredExecutables).toEqual([
      {
        name: "oxlint",
        status: "missing",
        rules: ["TS-003", "TS-005"],
        declarations: [],
      },
      {
        name: "oxlint-tsgolint",
        status: "missing",
        rules: ["TS-005"],
        declarations: [],
      },
    ]);
    expect(
      result.diagnostics.filter((item) => item.code === "foundation-convention-tool-missing"),
    ).toHaveLength(2);
  });

  test("accepts exact pinned local tooling required by installed conventions", () => {
    const result = foundationAudit(
      repository({
        oxlint: "1.81.0",
        "oxlint-tsgolint": "7.0.2001",
      }),
    );
    const tooling = executableTooling(result);

    expect(result.status).toBe("passed");
    expect(tooling.status).toBe("adopted");
    expect(tooling.requiredExecutables).toEqual([
      {
        name: "oxlint",
        status: "adopted",
        rules: ["TS-003", "TS-005"],
        declarations: [
          {
            path: "package.json",
            section: "devDependencies",
            version: "1.81.0",
          },
        ],
      },
      {
        name: "oxlint-tsgolint",
        status: "adopted",
        rules: ["TS-005"],
        declarations: [
          {
            path: "package.json",
            section: "devDependencies",
            version: "7.0.2001",
          },
        ],
      },
    ]);
  });

  test("reports floating convention executable versions as invalid rather than missing", () => {
    const result = foundationAudit(
      repository({
        oxlint: "^1.81.0",
        "oxlint-tsgolint": "7.0.2001",
      }),
    );
    const tooling = executableTooling(result);

    expect(result.status).toBe("failed");
    expect(tooling.status).toBe("invalid");
    expect(tooling.requiredExecutables.find((item) => item.name === "oxlint")?.status).toBe(
      "invalid",
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "foundation-convention-tool-version-invalid",
        path: "package.json",
      }),
    );
  });

  test("keeps adapter composition gaps diagnostic when direct convention enforcement is available", () => {
    const result = foundationAudit(
      repository(
        {
          oxlint: "1.81.0",
          "oxlint-tsgolint": "7.0.2001",
        },
        "eslint . --max-warnings 0",
      ),
    );
    const tooling = executableTooling(result);

    expect(result.status).toBe("passed");
    expect(tooling.status).toBe("adopted");
    expect(tooling.requiredExecutables.map((item) => [item.name, item.status])).toEqual([
      ["oxlint", "adopted"],
      ["oxlint-tsgolint", "adopted"],
    ]);
    expect(
      result.diagnostics.filter((item) => item.code === "foundation-convention-adapter-unresolved"),
    ).toHaveLength(2);
    expect(
      result.diagnostics.filter((item) => item.code === "foundation-convention-tool-missing"),
    ).toHaveLength(0);
  });

  test("still requires direct convention executables without a selected capability command", () => {
    const result = foundationAudit(repository(undefined, null, false));
    const tooling = executableTooling(result);

    expect(result.status).toBe("failed");
    expect(tooling.status).toBe("missing");
    expect(tooling.requiredExecutables.map((item) => [item.name, item.status])).toEqual([
      ["oxlint", "missing"],
      ["oxlint-tsgolint", "missing"],
    ]);
    expect(
      result.diagnostics.filter((item) => item.code === "foundation-convention-adapter-unresolved"),
    ).toHaveLength(2);
    expect(
      result.diagnostics.filter((item) => item.code === "foundation-convention-tool-missing"),
    ).toHaveLength(2);
    expect(
      result.diagnostics.filter(
        (item) => item.code === "foundation-required-capability-unresolved",
      ),
    ).toHaveLength(0);
  });

  test("does not require every workspace package to own a lint command", () => {
    const root = repository({
      oxlint: "1.81.0",
      "oxlint-tsgolint": "7.0.2001",
    });
    writeJson(join(root, "packages", "nested-app", "package.json"), {
      name: "nested-app",
      devDependencies: {
        typescript: "5.9.2",
      },
    });
    writeFileSync(join(root, "packages", "nested-app", "tsconfig.json"), "{}\n");

    const result = foundationAudit(root);
    const tooling = executableTooling(result);

    expect(result.status).toBe("passed");
    expect(tooling.status).toBe("adopted");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "foundation-convention-adapter-unresolved",
        path: "packages/nested-app",
      }),
    );
  });

  test("requires type-aware tooling for enforcement-only installed rules", () => {
    const result = foundationAudit(
      repository(
        {
          oxlint: "1.81.0",
        },
        "bunx oxlint@1.81.0 .",
        true,
        false,
      ),
    );
    const tooling = executableTooling(result);

    expect(result.status).toBe("failed");
    expect(tooling.status).toBe("missing");
    expect(tooling.requiredExecutables).toEqual([
      {
        name: "oxlint",
        status: "adopted",
        rules: ["TS-003", "TS-005"],
        declarations: [
          {
            path: "package.json",
            section: "devDependencies",
            version: "1.81.0",
          },
        ],
      },
      {
        name: "oxlint-tsgolint",
        status: "missing",
        rules: ["TS-005"],
        declarations: [],
      },
    ]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "foundation-convention-tool-missing" }),
    );
  });
});
