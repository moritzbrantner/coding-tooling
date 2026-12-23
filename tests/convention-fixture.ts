import { afterEach, beforeEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { conventionRegistryCommand } from "../src/convention-registry.ts";

const variables = ["CODING_AGENT_CONVENTIONS_ROOT", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/**
 * Give every test of the calling file its own convention source and rule cache, so no test reads
 * the real checkout or `~/.cache/coding-tooling`.
 */
export function isolateConventions() {
  let workspace = "";
  let saved: (string | undefined)[] = [];
  let registered: Record<string, { sources: string[]; assets: string[] }> = {};

  beforeEach(() => {
    saved = variables.map((name) => process.env[name]);
    workspace = mkdtempSync(join(tmpdir(), "convention-fixture-"));
    registered = {};
    process.env.CODING_AGENT_CONVENTIONS_ROOT = join(workspace, "source");
    process.env.XDG_CACHE_HOME = join(workspace, "cache");
    process.env.XDG_CONFIG_HOME = join(workspace, "config");
  });

  afterEach(() => {
    for (const [index, name] of variables.entries()) {
      const value = saved[index];
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    rmSync(workspace, { recursive: true, force: true });
  });

  return {
    /** Resolve rules from a source the test wrote itself. */
    use(source: string): void {
      process.env.CODING_AGENT_CONVENTIONS_ROOT = source;
    },

    /** Run `conventions init` from a source the test wrote and resolve later commands from it. */
    init(
      modules: string[],
      options: { root: string; conventionsRoot: string; profile?: string },
    ): ReturnType<typeof conventionRegistryCommand> {
      this.use(options.conventionsRoot);
      return conventionRegistryCommand("init", modules, options);
    },

    /** Add files to one module of the isolated source and select that module in a repository. */
    install(root: string, module: string, files: Record<string, string> = {}): void {
      const source = join(workspace, "source");
      for (const directory of ["principles", "conventions", "technologies"]) {
        mkdirSync(join(source, directory), { recursive: true });
      }
      write(source, "README.md", "# Conventions\n");
      for (const [path, content] of Object.entries(files)) {
        write(source, path, content);
      }
      const assets = new Set([...(registered[module]?.assets ?? []), ...Object.keys(files)]);
      registered[module] = { sources: ["README.md"], assets: [...assets] };
      write(
        source,
        "registry/registry.json",
        JSON.stringify({ schemaVersion: 1, modules: registered }),
      );

      const manifestPath = join(root, "conventions.json");
      const selected: string[] = existsSync(manifestPath)
        ? JSON.parse(readFileSync(manifestPath, "utf8")).modules
        : [];
      const manifest = {
        schemaVersion: 1,
        registry: "coding-agent-conventions",
        modules: [...new Set([...selected, module])],
      };
      write(root, "conventions.json", `${JSON.stringify(manifest, null, 2)}\n`);
    },

    /** Enforce one rule in a repository. */
    enforce(root: string, ruleId: string, enforcement: Record<string, unknown>): void {
      this.install(root, "fixture", {
        [`technologies/${ruleId}.json`]: `${JSON.stringify({ schemaVersion: 1, ruleId, enforcement })}\n`,
      });
    },
  };
}
