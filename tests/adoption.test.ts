import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { digest } from "../src/adoption-instructions.ts";
import { adoptionPortfolio } from "../src/adoption-portfolio.ts";
import { adoptionCommand, unifiedDiff } from "../src/adoption.ts";
import { conventionRegistryCommand } from "../src/convention-registry.ts";
import type { ResultStatus } from "../src/model.ts";
import { runCommand } from "../src/shared.ts";
import { isolateConventions } from "./convention-fixture.ts";

const conventions = isolateConventions();

type Plan = { id: string; approval: string; additions?: string[]; edits?: Edit[] };
type Edit = { path: string; beforeSha256: string | null; after: string };

function write(root: string, path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), "utf8");
}

const SHARED_RULE =
  "Keep root AGENTS.md concise: repository-wide invariants, ownership boundaries and entry points.";

function fixture(run: (root: string, source: string, workspace: string) => void): void {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), "coding-tooling-adoption-"));
  const root = join(workspace, "consumer");
  const source = join(workspace, "conventions");
  mkdirSync(root);
  try {
    write(source, "README.md", "# Conventions\n");
    write(source, "principles/README.md", "## PRINCIPLE-001 — Be explicit\n");
    write(
      source,
      "conventions/README.md",
      `## REPO-001 — Preserve local guidance\n\n## REPO-022 — Scope agent instructions\n\n- ${SHARED_RULE}\n`,
    );
    write(source, "technologies/rust/README.md", "## RUST-001 — Rust rule\n");
    write(source, "technologies/javascript/README.md", "## JS-001 — JavaScript rule\n");
    write(source, "technologies/typescript/README.md", "## TS-001 — TypeScript rule\n");
    write(source, "conventions/dependencies.md", "## DEP-001 — Dependency rule\n");
    write(source, "conventions/environment.md", "## ENV-001 — Environment rule\n");
    write(source, "conventions/git.md", "## GIT-001 — Git rule\n");
    write(
      source,
      "registry/registry.json",
      JSON.stringify({
        schemaVersion: 1,
        modules: {
          base: { sources: ["principles", "conventions/README.md"], dependencies: [] },
          rust: { sources: ["technologies/rust"], dependencies: ["base"] },
          javascript: { sources: ["technologies/javascript"], dependencies: ["base"] },
          typescript: { sources: ["technologies/typescript"], dependencies: ["base"] },
          dependencies: { sources: ["conventions/dependencies.md"], dependencies: ["base"] },
          environment: { sources: ["conventions/environment.md"], dependencies: ["base"] },
          git: { sources: ["conventions/git.md"], dependencies: ["base"] },
        },
      }),
    );
    conventions.use(source);
    run(root, source, workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

function git(root: string, ...args: string[]): void {
  const result = runCommand("git", [
    "-C",
    root,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    ...args,
  ]);
  if (result.status !== 0) {
    throw new Error(result.stderr);
  }
}

function commitAll(root: string): void {
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
}

function planResult(root: string, source: string, extra: Record<string, unknown> = {}) {
  const result = adoptionCommand("plan", { root, conventionsRoot: source, ...extra });
  expect(result.status).toBe("passed");
  return result;
}

function plan(root: string, source: string, extra: Record<string, unknown> = {}): Plan[] {
  return planResult(root, source, extra).data.groups as Plan[];
}

function group(root: string, source: string, id: string, extra: Record<string, unknown> = {}) {
  return plan(root, source, extra).find((item) => item.id === id);
}

function apply(root: string, source: string, selected: Plan, extra: Record<string, unknown> = {}) {
  return adoptionCommand("apply", {
    root,
    conventionsRoot: source,
    group: selected.id,
    approval: selected.approval,
    validate: false,
    ...extra,
  });
}

function codes(result: ReturnType<typeof adoptionCommand>): string[] {
  return result.diagnostics.map((diagnostic) => `${diagnostic.code} ${diagnostic.path ?? ""}`);
}

function chain(result: ReturnType<typeof adoptionCommand>, id: string): string[] {
  const chains = (result.data.instructions as { chains: { id: string; instructions: string[] }[] })
    .chains;
  return chains.find((entry) => entry.id === id)?.instructions ?? [];
}

describe("explicit repository adoption: conventions", () => {
  test("plans independent convention groups and installs only the approved technology selection", () => {
    fixture((root, source) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      write(root, "AGENTS.md", "# Local exception\n\nUse the owner-defined contract.\n");
      const groups = plan(root, source);
      expect(existsSync(join(root, "conventions.json"))).toBe(false);
      expect(groups).toContainEqual(
        expect.objectContaining({ id: "technology-conventions", additions: ["rust"] }),
      );
      const technology = groups.find((item) => item.id === "technology-conventions")!;
      const discretionary = groups.find((item) => item.id === "review-conventions")!;
      expect(apply(root, source, technology).status).toBe("passed");
      expect(conventionRegistryCommand("check", [], { root }).status).toBe("passed");
      expect(JSON.parse(read(root, "conventions.json")).modules).toEqual(["rust"]);
      expect(apply(root, source, discretionary).status).toBe("failed");
      expect(read(root, "AGENTS.md")).toContain("Local exception");
      expect(plan(root, source).some((item) => item.id === technology.id)).toBe(false);
    });
  });

  test("the CLI validates an applied group against the source given as an option", () => {
    fixture((root, source) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      const env = { ...process.env };
      delete env.CODING_AGENT_CONVENTIONS_ROOT;
      // The fixture's source is a sibling directory with another name, so only the option finds it.
      const cli = (...args: string[]) => {
        const command = [process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "adoption"];
        const options = ["--root", root, "--conventions-root", source, "--json"];
        const child = Bun.spawnSync([...command, ...args, ...options], { cwd: root, env });
        return JSON.parse(child.stdout.toString()) as ReturnType<typeof adoptionCommand>;
      };
      const approved = (cli("plan").data.groups as Plan[]).find(
        (item) => item.id === "technology-conventions",
      )!;
      const applied = cli("apply", approved.id, "--approval", approved.approval);
      expect(applied.diagnostics.map((item) => item.message).join("\n")).not.toContain(
        "coding-agent-conventions is unavailable",
      );
      expect(applied.status).not.toBe("error");
      expect(JSON.parse(read(root, "conventions.json")).modules).toEqual(["rust"]);
    });
  });

  test("distinguishes recommended and selected modules with manifest evidence", () => {
    fixture((root, source) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      const conventions = planResult(root, source).data.conventions as {
        modules: {
          module: string;
          recommendation: string | null;
          evidence: unknown[];
          selected: boolean;
        }[];
      };
      const rust = conventions.modules.find((entry) => entry.module === "rust")!;
      expect(rust).toMatchObject({
        recommendation: "technology",
        selected: false,
      });
      expect(rust.evidence).toContainEqual(expect.objectContaining({ path: ".", kind: "rust" }));
    });
  });

  test("warns when the convention authority checkout is behind its upstream", () => {
    fixture((root, source, workspace) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      commitAll(source);
      const authority = join(workspace, "authority");
      git(workspace, "clone", "-q", source, authority);
      const current = planResult(root, authority);
      expect(current.data.conventions).toMatchObject({
        authority: { status: "current", behind: 0, ahead: 0, dirty: false },
      });
      expect(codes(current).join("\n")).not.toContain("adoption-authority");

      write(source, "technologies/rust/README.md", "## RUST-001 — Rust rule, revised\n");
      git(source, "commit", "-q", "-am", "revise");
      git(authority, "fetch", "-q");
      const behind = planResult(root, authority);
      expect(behind.data.conventions).toMatchObject({
        authority: { status: "behind", behind: 1, ahead: 0 },
      });
      expect(codes(behind)).toContain(`adoption-authority-behind ${authority}`);

      write(authority, "README.md", "# Local edit\n");
      git(authority, "pull", "-q", "--ff-only");
      expect(codes(planResult(root, authority))).toContain(`adoption-authority-dirty ${authority}`);
    });
  });

  test("blocks unsafe destination links", () => {
    fixture((root, source) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      expect(conventions.init(["rust"], { root: source, conventionsRoot: source }).status).toBe(
        "passed",
      );
      const outside = read(source, "conventions.json");
      symlinkSync(join(source, "conventions.json"), join(root, "conventions.json"));
      write(source, "outside.md", "Outside\n");
      symlinkSync(join(source, "outside.md"), join(root, "AGENTS.md"));
      const result = adoptionCommand("plan", { root, conventionsRoot: source });
      expect(result.data.conventions).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining("Unsafe convention adoption file"),
      });
      expect(result.data.groups).toEqual([]);
      expect(codes(result)).toContain("adoption-unsafe-instructions AGENTS.md");
      expect(read(source, "conventions.json")).toBe(outside);
      expect(readFileSync(join(source, "outside.md"), "utf8")).toBe("Outside\n");
    });
  });

  test("reports an invalid conventions.json and leaves it alone", () => {
    fixture((root, source) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      write(root, "conventions.json", '{"schemaVersion":1}\n');
      const result = adoptionCommand("plan", { root, conventionsRoot: source });
      expect(result.status).toBe("error");
      expect(result.diagnostics[0]?.message).toContain("conventions.json is invalid");
      expect(read(root, "conventions.json")).toBe('{"schemaVersion":1}\n');
    });
  });

  test("a changed authority or selection invalidates an old approval", () => {
    fixture((root, source) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      commitAll(source);
      const outdated = group(root, source, "technology-conventions")!;
      write(source, "technologies/rust/README.md", "## RUST-001 — Revised rule\n");
      git(source, "commit", "-q", "-am", "revise");
      expect(apply(root, source, outdated).status).toBe("failed");
      expect(existsSync(join(root, "conventions.json"))).toBe(false);

      const planned = group(root, source, "technology-conventions")!;
      expect(conventions.init(["git"], { root, conventionsRoot: source }).status).toBe("passed");
      expect(apply(root, source, planned).status).toBe("failed");
      expect(JSON.parse(read(root, "conventions.json")).modules).toEqual(["git"]);

      const current = group(root, source, "technology-conventions")!;
      expect(apply(root, source, current).status).toBe("passed");
      expect(JSON.parse(read(root, "conventions.json")).modules).toEqual(["git", "rust"]);
      expect(group(root, source, current.id)).toBeUndefined();
    });
  });

  test("blocks convention groups while the selection has uncommitted changes", () => {
    fixture((root, source) => {
      write(root, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      expect(conventions.init(["rust"], { root, conventionsRoot: source }).status).toBe("passed");
      commitAll(root);
      write(root, "conventions.json", `${read(root, "conventions.json")}\n`);
      const result = planResult(root, source);
      expect(result.data.conventions).toMatchObject({ status: "blocked" });
      expect(String((result.data.conventions as { reason: string }).reason)).toContain(
        "conventions.json",
      );
    });
  });

  test("preserves explicit local exceptions and reports unresolved ones", () => {
    fixture((root, source) => {
      const config = {
        schemaVersion: 1,
        taskKnowledge: {
          schemaVersion: 1,
          scopes: [],
          exceptions: [
            { ruleId: "REPO-001", source: "docs/exception.md" },
            { ruleId: "NOPE-404", source: "docs/missing.md" },
          ],
        },
      };
      write(root, ".coding-tooling.json", `${JSON.stringify(config, null, 2)}\n`);
      write(root, "docs/exception.md", "Owner-approved exception.\n");
      write(root, "AGENTS.md", "# Root\n");
      const before = read(root, ".coding-tooling.json");
      const result = planResult(root, source);
      expect(result.data.exceptions).toEqual([
        expect.objectContaining({ ruleId: "REPO-001", sourceAvailable: true, preserved: true }),
        expect.objectContaining({ ruleId: "NOPE-404", sourceAvailable: false, preserved: true }),
      ]);
      expect(codes(result)).toContain("adoption-exception-unresolved docs/missing.md");
      const instructions = group(root, source, "instructions")!;
      expect(apply(root, source, instructions).status).toBe("passed");
      expect(read(root, ".coding-tooling.json")).toBe(before);
    });
  });
});

describe("explicit repository adoption: instruction inventory", () => {
  test("scaffolds actual package and crate scopes without rewriting substantive instructions", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root invariant\n");
      write(root, "Cargo.toml", '[workspace]\nmembers = ["crates/a", "crates/b"]\n');
      write(root, "crates/a/Cargo.toml", '[package]\nname = "a"\nversion = "0.1.0"\n');
      write(root, "crates/b/Cargo.toml", '[package]\nname = "b"\nversion = "0.1.0"\n');
      write(
        root,
        "crates/b/CLAUDE.md",
        "# Existing unique guidance\n\nAlways regenerate the parser tables first.\n",
      );
      const instructions = group(root, source, "instructions")!;
      expect(instructions.edits!.map((edit) => edit.path)).toEqual(["CLAUDE.md"]);
      const scaffolds = group(root, source, "boundary-scaffolds")!;
      const scaffold = scaffolds.edits!.find((edit) => edit.path === "crates/a/AGENTS.md")!;
      expect(scaffold.after).toContain("cargo test -p a");
      expect(existsSync(join(root, "crates/a/AGENTS.md"))).toBe(false);
      const applied = apply(root, source, instructions);
      expect(applied.status).toBe("passed");
      expect((applied.data.applied as { files: { diff: string }[] }).files[0]!.diff).toContain(
        "+++ b/",
      );
      expect(existsSync(join(root, "crates/a/AGENTS.md"))).toBe(false);
      expect(apply(root, source, group(root, source, "boundary-scaffolds")!).status).toBe("passed");
      expect(read(root, "CLAUDE.md")).toBe("@AGENTS.md\n");
      expect(read(root, "crates/a/CLAUDE.md")).toBe("@AGENTS.md\n");
      expect(read(root, "crates/a/AGENTS.md")).toContain("Cargo.toml");
      expect(read(root, "AGENTS.md")).toBe("# Root invariant\n");
      // The substantive CLAUDE.md without AGENTS.md is a separate, explicitly approved migration.
      expect(existsSync(join(root, "crates/b/AGENTS.md"))).toBe(false);
      expect(read(root, "crates/b/CLAUDE.md")).toContain("parser tables");
      expect(group(root, source, "instructions")).toBeUndefined();
    });
  });

  test("componentless repositories get no invented package instructions", () => {
    fixture((root, source) => {
      const result = planResult(root, source);
      expect(codes(result)).toContain("adoption-root-agents-missing AGENTS.md");
      expect(result.data.groups).not.toContainEqual(
        expect.objectContaining({ id: "instructions" }),
      );
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
    });
  });

  test("mixed-language workspaces report every manifest boundary and technology", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n");
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      write(root, "Cargo.toml", '[workspace]\nmembers = ["engine"]\n');
      write(root, "engine/Cargo.toml", '[package]\nname = "engine"\nversion = "0.1.0"\n');
      write(root, "engine/src/lib.rs", "pub fn f() {}\n");
      write(
        root,
        "web/package.json",
        JSON.stringify({ name: "web", scripts: { test: "bun test" } }),
      );
      const result = planResult(root, source);
      const boundaries = (result.data.instructions as { boundaries: { scope: string }[] })
        .boundaries;
      expect(boundaries.map((boundary) => boundary.scope)).toEqual(["engine", "web"]);
      const conventions = result.data.conventions as { technologies: string[] };
      expect(conventions.technologies).toEqual(expect.arrayContaining(["rust", "javascript"]));
      expect(group(root, source, "instructions")).toBeUndefined();
      const edits = group(root, source, "boundary-scaffolds")!.edits!.map((edit) => edit.path);
      expect(edits).toEqual([
        "engine/AGENTS.md",
        "engine/CLAUDE.md",
        "web/AGENTS.md",
        "web/CLAUDE.md",
      ]);
    });
  });

  test("bounds per-boundary chains in very large monorepos", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n");
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      for (let index = 0; index < 52; index += 1) {
        write(root, `packages/p${index}/package.json`, JSON.stringify({ name: `p${index}` }));
      }
      write(root, "packages/p7/AGENTS.md", "# P7\n\n- Local rule.\n");
      write(root, "packages/p7/CLAUDE.md", "@AGENTS.md\n");
      const result = planResult(root, source);
      const chains = (result.data.instructions as { chains: { id: string }[] }).chains;
      expect(chains.map((entry) => entry.id)).toEqual(["repository", "boundary:packages/p7"]);
      expect(codes(result)).toContain("adoption-discovery-bounded ");
      const requested = planResult(root, source, { targets: ["packages/p3"] });
      expect(chain(requested, "requested")).toEqual(["AGENTS.md", "CLAUDE.md"]);
    });
  });

  test("resolves inherited chains for sibling and cross-boundary tasks and flags inherited duplicates", () => {
    fixture((root, source) => {
      const invariant = "- Never write migrations by hand; generate them from the schema.\n";
      write(root, "AGENTS.md", `# Root\n\n${invariant}`);
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      write(root, "packages/api/package.json", JSON.stringify({ name: "api" }));
      write(
        root,
        "packages/api/AGENTS.md",
        `# API\n\n${invariant}- API-only contract tests live in contract/.\n`,
      );
      write(root, "packages/api/CLAUDE.md", "@AGENTS.md\n");
      write(root, "packages/ui/package.json", JSON.stringify({ name: "ui" }));
      write(
        root,
        "packages/ui/AGENTS.md",
        "# UI\n\n- UI-only: components never fetch data directly.\n",
      );
      write(root, "packages/ui/CLAUDE.md", "@AGENTS.md\n");
      const result = planResult(root, source);
      expect(codes(result)).toContain(
        "adoption-duplicate-inherited-instruction packages/api/AGENTS.md:3",
      );
      expect(chain(result, "boundary:packages/api")).toEqual([
        "AGENTS.md",
        "CLAUDE.md",
        "packages/api/AGENTS.md",
        "packages/api/CLAUDE.md",
      ]);
      expect(chain(result, "boundary:packages/ui")).not.toContain("packages/api/AGENTS.md");
      expect(chain(result, "cross-boundary")).toEqual(
        expect.arrayContaining(["AGENTS.md", "packages/api/AGENTS.md", "packages/ui/AGENTS.md"]),
      );
      const requested = planResult(root, source, { targets: ["packages/ui/package.json"] });
      expect(chain(requested, "requested")).toEqual([
        "AGENTS.md",
        "CLAUDE.md",
        "packages/ui/AGENTS.md",
        "packages/ui/CLAUDE.md",
      ]);
      expect(result.data.groups).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ id: "instructions" })]),
      );
    });
  });

  test("reports sibling duplicates, shared-rule copies, broken references and unlinked canonical context", () => {
    fixture((root, source) => {
      const shared = "- Release notes are generated from conventional commit messages.\n";
      write(
        root,
        "AGENTS.md",
        `# Root\n\n- ${SHARED_RULE}\n- See [design](docs/missing.md) and @docs/absent.md\n- [outside](../../etc/passwd)\n`,
      );
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      write(root, "CONTEXT.md", "# Glossary\n");
      write(root, "a/package.json", JSON.stringify({ name: "a" }));
      write(root, "a/AGENTS.md", `# A\n\n${shared}`);
      write(root, "b/package.json", JSON.stringify({ name: "b" }));
      write(root, "b/AGENTS.md", `# B\n\n${shared}`);
      const result = planResult(root, source);
      const found = codes(result);
      expect(found).toContain("adoption-duplicate-sibling-instruction a/AGENTS.md:3");
      expect(found).toContain("adoption-shared-rule-copy AGENTS.md:3");
      expect(found).toContain("adoption-instruction-reference-broken AGENTS.md:4");
      expect(found).toContain("adoption-instruction-reference-outside AGENTS.md:5");
      expect(found).toContain("adoption-canonical-context-unlinked CONTEXT.md");
      expect(
        result.diagnostics.find((d) => d.code === "adoption-shared-rule-copy")!.message,
      ).toContain("REPO-022");
    });
  });

  test("a code-span path reference links canonical context", () => {
    fixture((root, source) => {
      write(
        root,
        "AGENTS.md",
        "# Root\n\n- Read `CONTEXT.md` for vocabulary and `docs/adr/` for decisions.\n",
      );
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      write(root, "CONTEXT.md", "# Glossary\n");
      write(root, "docs/adr/0001-x.md", "# X\n");
      write(root, "docs/specs/s.md", "# S\n");
      const result = planResult(root, source);
      expect(codes(result)).not.toContain("adoption-canonical-context-unlinked CONTEXT.md");
      expect(codes(result)).not.toContain("adoption-canonical-context-unlinked docs/adr");
      expect(codes(result)).toContain("adoption-canonical-context-unlinked docs/specs");
    });
  });

  test("nested AGENTS.md without manifest evidence is a review candidate, not an error", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n");
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      write(root, "docs/AGENTS.md", "# Docs\n");
      write(root, "docs/CLAUDE.md", "@AGENTS.md\n");
      const result = planResult(root, source);
      expect(codes(result)).toContain("adoption-scope-unevidenced docs/AGENTS.md");
      expect(result.status).toBe("passed");
    });
  });

  test("existing correct import-only adapters need no edits and planning is deterministic", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n");
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      write(root, "pkg/package.json", JSON.stringify({ name: "pkg" }));
      write(root, "pkg/AGENTS.md", "# Pkg\n");
      write(root, "pkg/CLAUDE.md", "@AGENTS.md\n");
      const first = planResult(root, source);
      const second = planResult(root, source);
      expect({ ...second, durationMs: 0 }).toEqual({ ...first, durationMs: 0 });
      expect(first.data.groups).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ kind: "instructions" })]),
      );
    });
  });
});

describe("explicit repository adoption: substantive CLAUDE.md", () => {
  test("CLAUDE.md with unique guidance next to AGENTS.md is surfaced, not overwritten", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n\n- Shared rule that both files state verbatim here.\n");
      write(
        root,
        "CLAUDE.md",
        "# Claude\n\n- Shared rule that both files state verbatim here.\n- Claude-only: run the slow suite before pushing.\n",
      );
      const result = planResult(root, source);
      expect(codes(result)).toContain("adoption-claude-review CLAUDE.md");
      expect(
        result.diagnostics.find((d) => d.code === "adoption-claude-review")!.message,
      ).toContain("line 4");
      expect(result.data.groups).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ kind: "instructions" })]),
      );
    });
  });

  test("CLAUDE.md fully covered by its AGENTS.md chain becomes the adapter", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n\n- Shared rule that both files state verbatim here.\n");
      write(
        root,
        "CLAUDE.md",
        "# Claude\n\n@AGENTS.md\n\n* Shared rule that both files state verbatim here.\n",
      );
      const instructions = group(root, source, "instructions")!;
      expect(instructions.edits).toEqual([
        expect.objectContaining({ path: "CLAUDE.md", after: "@AGENTS.md\n" }),
      ]);
      expect(apply(root, source, instructions).status).toBe("passed");
      expect(read(root, "CLAUDE.md")).toBe("@AGENTS.md\n");
    });
  });

  test("substantive CLAUDE.md without AGENTS.md migrates verbatim in its own group", () => {
    fixture((root, source) => {
      const guidance = "# Guidance\n\n- Keep the public API frozen until 2.0.\n";
      write(root, "CLAUDE.md", guidance);
      const migration = group(root, source, "claude-migration")!;
      expect(migration.edits!.map((edit) => [edit.path, edit.after])).toEqual([
        ["AGENTS.md", guidance],
        ["CLAUDE.md", "@AGENTS.md\n"],
      ]);
      expect(apply(root, source, migration).status).toBe("passed");
      expect(read(root, "AGENTS.md")).toBe(guidance);
      expect(read(root, "CLAUDE.md")).toBe("@AGENTS.md\n");
      // Repeat apply with the old approval changes nothing.
      expect(apply(root, source, migration).status).toBe("failed");
      expect(read(root, "AGENTS.md")).toBe(guidance);
      expect(group(root, source, "claude-migration")).toBeUndefined();
    });
  });

  test("CLAUDE.md with @ imports is never migrated mechanically", () => {
    fixture((root, source) => {
      write(root, "CLAUDE.md", "@docs/notes.md\n\n- Keep the public API frozen until 2.0.\n");
      write(root, "docs/notes.md", "notes\n");
      const result = planResult(root, source);
      expect(codes(result)).toContain("adoption-claude-review CLAUDE.md");
      expect(result.data.groups).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ id: "claude-migration" })]),
      );
    });
  });
});

describe("explicit repository adoption: ownership, staleness and safety", () => {
  test("rejects a stale instruction plan before creating any file", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Original\n");
      const instructions = group(root, source, "instructions")!;
      write(root, "AGENTS.md", "# Changed\n");
      expect(apply(root, source, instructions).status).toBe("failed");
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    });
  });

  test("dirty and untracked instruction files are reported and never edited", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n\n- Shared rule that both files state verbatim here.\n");
      write(root, "CLAUDE.md", "- Shared rule that both files state verbatim here.\n");
      commitAll(root);
      write(root, "CLAUDE.md", "- Shared rule that both files state verbatim here.\n\n");
      write(root, "pkg/package.json", JSON.stringify({ name: "pkg" }));
      write(root, "pkg/CLAUDE.md", "- Local scratch note that nobody committed yet.\n");
      const result = planResult(root, source);
      expect(codes(result)).toContain("adoption-instruction-dirty CLAUDE.md");
      expect(codes(result)).toContain("adoption-instruction-untracked pkg/CLAUDE.md");
      const edits = (result.data.groups as Plan[]).flatMap((item) => item.edits ?? []);
      expect(edits.map((edit) => edit.path)).not.toContain("CLAUDE.md");
      expect(edits.map((edit) => edit.path)).not.toContain("pkg/CLAUDE.md");
    });
  });

  test("dirty detection works when the selected root is a subdirectory of a checkout", () => {
    fixture((root, source) => {
      write(root, "sub/AGENTS.md", "# Sub\n\n- Shared rule that both files state verbatim here.\n");
      write(root, "sub/CLAUDE.md", "- Shared rule that both files state verbatim here.\n");
      commitAll(root);
      write(root, "sub/CLAUDE.md", "- Shared rule that both files state verbatim here.\n\n");
      const result = planResult(join(root, "sub"), source);
      expect(codes(result)).toContain("adoption-instruction-dirty CLAUDE.md");
    });
  });

  test("nested checkouts have unknown ownership and are excluded", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n");
      write(root, "vendor/lib/package.json", JSON.stringify({ name: "lib" }));
      mkdirSync(join(root, "vendor/lib/.git"));
      const result = planResult(root, source);
      expect(codes(result)).toContain("adoption-unsafe-scope vendor/lib/package.json");
      expect(result.data.conventions).toMatchObject({ status: "blocked" });
      const edits = (result.data.groups as Plan[]).flatMap((item) => item.edits ?? []);
      expect(edits.some((edit) => edit.path.startsWith("vendor/"))).toBe(false);
    });
  });

  test("symlinked directories are not traversed for instruction edits", () => {
    fixture((root, source, workspace) => {
      write(root, "AGENTS.md", "# Root\n");
      write(workspace, "elsewhere/package.json", JSON.stringify({ name: "elsewhere" }));
      symlinkSync(join(workspace, "elsewhere"), join(root, "linked"), "dir");
      const edits = plan(root, source).flatMap((item) => item.edits ?? []);
      expect(edits.some((edit) => edit.path.startsWith("linked/"))).toBe(false);
      expect(existsSync(join(workspace, "elsewhere/AGENTS.md"))).toBe(false);
    });
  });

  test("apply runs ordinary validation and reports unavailable evidence", () => {
    fixture((root, source) => {
      write(root, "AGENTS.md", "# Root\n");
      const instructions = group(root, source, "instructions")!;
      const result = apply(root, source, instructions, { validate: true });
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(true);
      const validation = result.data.validation as { status: ResultStatus; tier: string };
      expect(validation.tier).toBe("fast");
      expect(validation.status).not.toBe("not-run");
      expect(result.status).toBe(validation.status === "error" ? "unavailable" : validation.status);
    });
  });
});

function proposal(workspace: string, value: unknown): string {
  const path = join(workspace, "proposal.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

describe("explicit repository adoption: proposals", () => {
  const rootRule = "- Root-wide: every change needs a changelog entry.";
  const apiRule = "- API-only: contract tests live in contract/.";

  function setup(root: string): { agents: string; claude: string } {
    const agents = `# Root\n\n${rootRule}\n`;
    const claude = `# Claude\n\n${rootRule}\n${apiRule}\n`;
    write(root, "AGENTS.md", agents);
    write(root, "CLAUDE.md", claude);
    write(root, "api/package.json", JSON.stringify({ name: "api" }));
    write(root, "api/AGENTS.md", "# API\n");
    write(root, "api/CLAUDE.md", "@AGENTS.md\n");
    return { agents, claude };
  }

  test("an approved relocation with provenance moves unique guidance into AGENTS.md", () => {
    fixture((root, source, workspace) => {
      const { agents, claude } = setup(root);
      const path = proposal(workspace, {
        schemaVersion: 1,
        rationale: "Move CLAUDE.md-only guidance into the AGENTS.md authority",
        edits: [
          {
            path: "AGENTS.md",
            beforeSha256: digest(agents),
            after: `${agents}${apiRule}\n`,
            reason: "Relocate unique CLAUDE.md guidance",
            provenance: [{ path: "CLAUDE.md" }],
          },
          {
            path: "CLAUDE.md",
            beforeSha256: digest(claude),
            after: "@AGENTS.md\n",
            reason: "Import-only adapter",
            provenance: [{ path: "CLAUDE.md" }],
          },
        ],
      });
      const selected = group(root, source, "proposal", { proposalPath: path })!;
      expect(apply(root, source, selected, { proposalPath: path }).status).toBe("passed");
      expect(read(root, "AGENTS.md")).toContain("API-only");
      expect(read(root, "CLAUDE.md")).toBe("@AGENTS.md\n");
    });
  });

  test("proposals that drop or narrow guidance are refused unless retired explicitly", () => {
    fixture((root, source, workspace) => {
      const { agents, claude } = setup(root);
      const dropping = proposal(workspace, {
        schemaVersion: 1,
        rationale: "Condense",
        edits: [
          {
            path: "CLAUDE.md",
            beforeSha256: digest(claude),
            after: "@AGENTS.md\n",
            reason: "Adapter",
            provenance: [{ path: "CLAUDE.md" }],
          },
        ],
      });
      const dropped = planResult(root, source, { proposalPath: dropping });
      expect(codes(dropped)).toContain("adoption-proposal-drops-guidance CLAUDE.md:4");
      expect(dropped.data.groups).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ id: "proposal" })]),
      );

      const narrowing = proposal(workspace, {
        schemaVersion: 1,
        rationale: "Move root rule into the API package",
        edits: [
          {
            path: "AGENTS.md",
            beforeSha256: digest(agents),
            after: "# Root\n",
            reason: "Narrow",
            provenance: [{ path: "AGENTS.md" }],
          },
          {
            path: "api/AGENTS.md",
            beforeSha256: digest("# API\n"),
            after: `# API\n\n${rootRule}\n`,
            reason: "Narrow",
            provenance: [{ path: "AGENTS.md" }],
          },
        ],
      });
      // CLAUDE.md still states the root rule at root scope, so only the AGENTS.md copy is checked.
      write(root, "CLAUDE.md", "@AGENTS.md\n");
      const narrowed = planResult(root, source, { proposalPath: narrowing });
      expect(codes(narrowed)).toContain("adoption-proposal-narrows-scope AGENTS.md:3");

      const retiring = proposal(workspace, {
        schemaVersion: 1,
        rationale: "Retire an obsolete rule",
        edits: [
          {
            path: "AGENTS.md",
            beforeSha256: digest(agents),
            after: "# Root\n",
            reason: "Obsolete",
            provenance: [{ path: "AGENTS.md" }],
          },
        ],
        retired: [{ path: "AGENTS.md", text: rootRule, reason: "Changelog is generated now" }],
      });
      expect(group(root, source, "proposal", { proposalPath: retiring })).toBeDefined();
    });
  });

  test("proposals may not touch other files or stale content", () => {
    fixture((root, source, workspace) => {
      setup(root);
      const path = proposal(workspace, {
        schemaVersion: 1,
        rationale: "Bad",
        edits: [
          {
            path: "README.md",
            beforeSha256: null,
            after: "x\n",
            reason: "Not an instruction file",
            provenance: [{ path: "AGENTS.md" }],
          },
          {
            path: "AGENTS.md",
            beforeSha256: digest("stale\n"),
            after: "x\n",
            reason: "Stale",
            provenance: [{ path: "AGENTS.md" }],
          },
        ],
      });
      const result = planResult(root, source, { proposalPath: path });
      expect(codes(result).filter((code) => code.startsWith("adoption-proposal-invalid"))).toEqual([
        "adoption-proposal-invalid README.md",
        "adoption-proposal-invalid AGENTS.md",
      ]);
    });
  });
});

test("unified diff marks created and changed lines", () => {
  expect(unifiedDiff("A.md", null, "x\n")).toBe("--- /dev/null\n+++ b/A.md\n@@ -0,0 +1,1 @@\n+x\n");
  expect(unifiedDiff("A.md", "a\nb\n", "a\nc\n")).toContain(" a\n-b\n+c\n");
});

describe("adoption portfolio", () => {
  test("classifies explicitly selected repositories without changing them", () => {
    fixture((root, source, workspace) => {
      const fleet = join(workspace, "fleet");
      const installed = join(fleet, "installed");
      const bare = join(fleet, "bare");
      write(installed, "Cargo.toml", '[package]\nname = "pilot"\nversion = "0.1.0"\n');
      write(installed, "AGENTS.md", "# Root\n");
      write(installed, "CLAUDE.md", "@AGENTS.md\n");
      expect(conventions.init(["rust"], { root: installed, conventionsRoot: source }).status).toBe(
        "passed",
      );
      write(bare, "README.md", "# Bare\n");
      commitAll(installed);
      commitAll(bare);
      const result = adoptionPortfolio({ fleetRoot: fleet, conventionsRoot: source });
      expect(result.status).toBe("passed");
      const summary = result.data.summary as Record<string, string[]>;
      expect(summary["not-installed"]).toEqual(["bare"]);
      expect(summary["instruction-gaps"]).toContain("bare");
      expect(existsSync(join(bare, "AGENTS.md"))).toBe(false);
      for (const repository of [installed, bare]) {
        expect(runCommand("git", ["status", "--porcelain"], repository).stdout).toBe("");
      }
      expect(root).toBeDefined();
    });
  });

  test("requires an explicit repository selection", () => {
    const result = adoptionPortfolio({});
    expect(result.status).toBe("unavailable");
    expect(result.diagnostics[0]!.code).toBe("adoption-portfolio-empty");
  });
});

describe("adoption enforcement preview", () => {
  function enforcedFixture(root: string, source: string): void {
    write(
      source,
      "technologies/typescript/TS-002.json",
      JSON.stringify({
        schemaVersion: 1,
        ruleId: "TS-002",
        enforcement: {
          kind: "oxlint",
          technologies: ["typescript"],
          config: { categories: { correctness: "off" }, rules: { "no-debugger": "error" } },
        },
      }),
    );
    write(
      source,
      "technologies/typescript/TS-003.json",
      JSON.stringify({
        schemaVersion: 1,
        ruleId: "TS-003",
        enforcement: {
          kind: "oxlint",
          technologies: ["typescript"],
          config: { options: { typeAware: true }, rules: {} },
        },
      }),
    );
    write(root, "package.json", JSON.stringify({ name: "web", scripts: { test: "bun test" } }));
    const registry = JSON.parse(read(source, "registry/registry.json"));
    registry.modules.typescript.assets = [
      "technologies/typescript/TS-002.json",
      "technologies/typescript/TS-003.json",
    ];
    write(source, "registry/registry.json", JSON.stringify(registry));
    write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
    write(root, "src/index.ts", "export function f(): void {\n  debugger;\n}\n");
    write(root, "AGENTS.md", "# Root\n");
    write(root, "CLAUDE.md", "@AGENTS.md\n");
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    symlinkSync(
      realpathSync(join(import.meta.dir, "../node_modules/.bin/oxlint")),
      join(root, "node_modules/.bin/oxlint"),
    );
  }

  test("plan previews newly enforced rules and missing tool prerequisites", () => {
    // `bun run test` puts this repository's node_modules/.bin (with tsgolint) on PATH; hide it so
    // the prerequisite is genuinely missing for the fixture.
    const path = process.env.PATH;
    process.env.PATH = (path ?? "")
      .split(":")
      .filter((entry) => !entry.includes("node_modules"))
      .join(":");
    try {
      previewsMissingPrerequisites();
    } finally {
      process.env.PATH = path;
    }
  });

  function previewsMissingPrerequisites(): void {
    fixture((root, source) => {
      enforcedFixture(root, source);
      const result = planResult(root, source);
      const technology = (
        result.data.groups as (Plan & {
          newEnforcement: {
            ruleId: string;
            status: string;
            violations: number | null;
            missingTools: string[];
          }[];
        })[]
      ).find((item) => item.id === "technology-conventions")!;
      expect(technology.newEnforcement).toContainEqual(
        expect.objectContaining({
          ruleId: "TS-002",
          status: "failed",
          violations: 1,
          sample: [expect.stringContaining("src/index.ts:2:3")],
        }),
      );
      expect(technology.newEnforcement).toContainEqual(
        expect.objectContaining({
          ruleId: "TS-003",
          status: "unavailable",
          missingTools: ["oxlint-tsgolint"],
        }),
      );
      expect(codes(result)).toContain("adoption-enforcement-would-fail technology-conventions");
      expect(codes(result)).toContain(
        "adoption-enforcement-prerequisite-missing technology-conventions",
      );
      // Preview counts are informative: fixing the code does not invalidate the approval.
      write(root, "src/index.ts", "export function f(): void {}\n");
      const fixed = (
        planResult(root, source).data.groups as (Plan & {
          newEnforcement: { ruleId: string; status: string }[];
        })[]
      ).find((item) => item.id === "technology-conventions")!;
      expect(fixed.approval).toBe(technology.approval);
      expect(fixed.newEnforcement).toContainEqual(
        expect.objectContaining({ ruleId: "TS-002", status: "passed" }),
      );
    });
  }

  test("finds oxlint-tsgolint through its tsgolint binary", () => {
    fixture((root, source) => {
      enforcedFixture(root, source);
      symlinkSync(
        realpathSync(join(import.meta.dir, "../node_modules/.bin/tsgolint")),
        join(root, "node_modules/.bin/tsgolint"),
      );
      const technology = (
        planResult(root, source).data.groups as (Plan & {
          newEnforcement: { ruleId: string; missingTools: string[] }[];
        })[]
      ).find((item) => item.id === "technology-conventions")!;
      expect(technology.newEnforcement).toContainEqual(
        expect.objectContaining({ ruleId: "TS-003", missingTools: [] }),
      );
    });
  });

  test("enforcement honours the repository's oxlint ignore boundary", () => {
    fixture((root, source) => {
      enforcedFixture(root, source);
      write(root, "src/index.ts", "export function f(): void {}\n");
      write(root, "fixtures/sample/index.ts", "export function g(): void {\n  debugger;\n}\n");
      const preview = () =>
        (
          planResult(root, source).data.groups as (Plan & {
            newEnforcement: { ruleId: string; status: string; violations: number | null }[];
          })[]
        )
          .find((item) => item.id === "technology-conventions")!
          .newEnforcement.find((item) => item.ruleId === "TS-002");
      expect(preview()).toMatchObject({ status: "failed", violations: 1 });
      write(root, ".oxlintrc.json", JSON.stringify({ ignorePatterns: ["fixtures/**"] }));
      expect(preview()).toMatchObject({ status: "passed", violations: 0 });
    });
  });

  test("apply --normalize runs the repository autofixers before validation", () => {
    for (const normalize of [false, true]) {
      fixture((root, source) => {
        enforcedFixture(root, source);
        const registry = JSON.parse(read(source, "registry/registry.json"));
        registry.modules.typescript.assets = ["technologies/typescript/TS-002.json"];
        write(source, "registry/registry.json", JSON.stringify(registry));
        write(root, "src/index.ts", "export function f(): void {}\n");
        write(
          root,
          "package.json",
          JSON.stringify({
            name: "web",
            scripts: { "format:check": "oxfmt --check .", "format:write": "oxfmt ." },
          }),
        );
        write(
          root,
          ".coding-tooling.json",
          JSON.stringify({ schemaVersion: 1, tiers: { fast: ["format:check"] } }),
        );
        write(root, "src/messy.ts", "export const value   =  {a:1};\n");
        write(root, ".gitignore", "node_modules/\n");
        symlinkSync(
          realpathSync(join(import.meta.dir, "../node_modules/.bin/oxfmt")),
          join(root, "node_modules/.bin/oxfmt"),
        );
        commitAll(root);
        const technology = group(root, source, "technology-conventions")!;
        const result = apply(root, source, technology, { validate: true, normalize });
        const followUp = result.data.followUp as string[];
        if (normalize) {
          expect(result.data.normalization).toMatchObject({
            status: "passed",
            changed: true,
            normalizers: [".:format:check:oxfmt passed"],
          });
          expect(read(root, "src/messy.ts")).toBe("export const value = { a: 1 };\n");
          expect(result.data.validation).toMatchObject({ status: "passed" });
          expect(followUp.join("\n")).not.toContain("coding-tooling normalize");
        } else {
          expect(result.data.normalization).toBeUndefined();
          expect(result.data.validation).toMatchObject({ status: "failed" });
          expect(followUp[0]).toContain("coding-tooling normalize");
        }
      });
    }
  }, 30_000);

  test("toolchain declares convention tools where CI installs them, before the convention group", () => {
    fixture((root, source) => {
      enforcedFixture(root, source);
      const plans = plan(root, source) as (Plan & {
        install?: { path: string; command: string[] }[];
        tools?: Record<string, string[]>;
      })[];
      const ids = plans.map((item) => item.id);
      expect(ids.indexOf("toolchain")).toBeLessThan(ids.indexOf("technology-conventions"));
      const toolchain = plans.find((item) => item.id === "toolchain")!;
      expect(toolchain.tools).toEqual({ ".": ["oxlint", "oxlint-tsgolint", "oxfmt"] });
      expect(toolchain.install).toEqual([
        { path: ".", command: ["npm", "install", "--no-package-lock"] },
      ]);
      const own = JSON.parse(read(join(import.meta.dir, ".."), "package.json"));
      const manifest = JSON.parse(toolchain.edits![0]!.after);
      expect(manifest.devDependencies).toEqual({
        oxfmt: own.devDependencies.oxfmt,
        oxlint: own.devDependencies.oxlint,
        "oxlint-tsgolint": own.devDependencies["oxlint-tsgolint"],
      });
      expect(manifest.scripts).toEqual({
        test: "bun test",
        lint: "oxlint .",
        "lint:fix": "oxlint --fix .",
        "format:check": "oxfmt --check .",
        "format:write": "oxfmt .",
      });

      const commands: string[][] = [];
      const result = apply(root, source, toolchain, {
        install: (command: string[]) => {
          commands.push(command);
          return { command, status: 0, stdout: "", stderr: "" };
        },
      });
      expect(result.status).toBe("passed");
      expect(commands).toEqual([["npm", "install", "--no-package-lock"]]);
      expect(JSON.parse(read(root, "package.json")).devDependencies.oxlint).toBe(
        own.devDependencies.oxlint,
      );
    });
  });

  test("toolchain uses the lockfile's package manager and flags another linter", () => {
    fixture((root, source) => {
      enforcedFixture(root, source);
      write(
        root,
        "package.json",
        JSON.stringify({
          name: "web",
          scripts: { lint: "eslint .", "format:check": "prettier --check ." },
          devDependencies: { oxlint: "1.0.0" },
        }),
      );
      write(root, "bun.lock", "");
      const toolchain = (
        plan(root, source) as (Plan & {
          install?: { path: string; command: string[] }[];
          tools?: Record<string, string[]>;
        })[]
      ).find((item) => item.id === "toolchain")!;
      expect(toolchain.tools).toEqual({ ".": ["oxlint-tsgolint"] });
      expect(toolchain.install).toEqual([{ path: ".", command: ["bun", "install"] }]);
      const manifest = JSON.parse(toolchain.edits![0]!.after);
      expect(manifest.scripts).toEqual({ lint: "eslint .", "format:check": "prettier --check ." });
      expect(codes(planResult(root, source))).toContain(
        "adoption-toolchain-other-linter package.json",
      );
    });
  });

  test("apply explains convention groups blocked by its own uncommitted selection", () => {
    fixture((root, source) => {
      enforcedFixture(root, source);
      write(root, ".gitignore", "node_modules/\n");
      commitAll(root);
      const technology = group(root, source, "technology-conventions")!;
      const result = apply(root, source, technology);
      expect(result.status).toBe("passed");
      // The fixture symlinks oxlint without declaring it, so the toolchain group remains.
      expect(result.data.remainingGroups).toEqual(["toolchain"]);
      expect(String((result.data.blockedGroups as { conventions: string }).conventions)).toContain(
        "uncommitted",
      );
      expect((result.data.followUp as string[])[1]).toContain("git commit");
    });
  });
});
