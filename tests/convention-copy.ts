import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { conventionRegistryCommand } from "../src/convention-registry.ts";

/** Initialize a repository that still commits a `.conventions/` copy, as `init` did before live consumers. */
export function initWithCopy(
  modules: string[],
  options: Parameters<typeof conventionRegistryCommand>[2],
): ReturnType<typeof conventionRegistryCommand> {
  const initialized = conventionRegistryCommand("init", modules, options);
  if (initialized.status !== "passed") {
    return initialized;
  }
  mkdirSync(join(options.root, ".conventions"), { recursive: true });
  return conventionRegistryCommand("update", [], options);
}
