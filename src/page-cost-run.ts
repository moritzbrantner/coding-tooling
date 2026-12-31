// Opens a page in Chromium and takes its cost (page-cost.ts). It draws with SwiftShader, on the processor,
// as the shared runners of GitHub do: the counts do not depend on it, and slow programs show.
import { existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";

import {
  MODEL_FILE,
  type Counts,
  type PageCost,
  type PageCostData,
  modelNames,
  perFrame,
  probe,
} from "./page-cost.ts";

export type PageCostOptions = {
  /** A built page's folder, or an address. */
  page: string;
  /** What it is compared with, opened in the same way. */
  against?: string | undefined;
  /** Appended to the address: `?renderer=webgl2&track=1`. */
  query?: string | undefined;
  /** The buttons to press on the way to the scene, one after the other. */
  press?: string[] | undefined;
  /** An expression that is true in the page once it is ready. Without one, it is ready when for three
   * seconds it built no program more. */
  ready?: string | undefined;
  /** Seconds a page may take to become ready. */
  timeout?: number | undefined;
};
export type PageCostResult = {
  schemaVersion: 1;
  operation: "page-cost";
  status: "passed" | "unavailable" | "error";
  durationMs: number;
  data: PageCostData | Record<string, never>;
  diagnostics: { message: string }[];
};

const FLAGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
const MEASURED_MS = 10_000;
const MEASURED_FRAMES = 4;
/** So long after the last program a page counts as ready, and so long it may draw nothing at all. */
const QUIET_MS = 3000;
const NOTHING_MS = 20_000;

function serve(folder: string) {
  const root = resolve(folder);
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = normalize(decodeURIComponent(new URL(request.url).pathname));
      const inner = path.endsWith("/") ? join(path, "index.html") : path;
      const file = Bun.file(join(root, inner));
      if (!(await file.exists())) {
        return new Response("not found", { status: 404 });
      }
      // An archive is a file here, not an encoding of the answer.
      const type = extname(inner) === ".gz" ? "application/gzip" : file.type;
      return new Response(file, { headers: { "content-type": type } });
    },
  });
}

type Browser = import("playwright-core").Browser;

async function costOf(
  browser: Browser,
  page: string,
  { query = "", press = [], ready, timeout = 300 }: PageCostOptions,
): Promise<PageCost> {
  const folder = existsSync(page) && statSync(page).isDirectory() ? page : null;
  const server = folder ? serve(folder) : null;
  const tab = await browser.newPage({ viewport: { width: 960, height: 540 } });
  try {
    const failures: string[] = [];
    tab.on("pageerror", (error) => failures.push(error.message));
    const files: Promise<readonly [string, Buffer] | null>[] = [];
    tab.on("response", (response) => {
      const path = decodeURIComponent(new URL(response.url()).pathname).replace(/^\//, "");
      if (MODEL_FILE.test(path) && response.ok()) {
        files.push(
          response.body().then(
            (bytes) => [path, bytes] as const,
            () => null,
          ),
        );
      }
    });
    await tab.addInitScript(probe);
    const look = () =>
      tab.evaluate(() =>
        structuredClone((window as unknown as { pageCostCounts: Counts }).pageCostCounts),
      );
    let from = performance.now();
    await tab.goto((server ? server.url.href : page) + query, { timeout: timeout * 1000 });
    for (const name of press) {
      from = performance.now();
      await tab
        .getByRole("button", { name })
        .first()
        .click({ timeout: timeout * 1000 });
    }
    let quiet = { since: performance.now(), programs: -1 };
    for (;;) {
      if (performance.now() - from > timeout * 1000) {
        const why = failures.length ? `: ${failures.at(-1)}` : "";
        throw new Error(`${page} was not ready after ${timeout} s${why}`);
      }
      if (ready !== undefined) {
        if (await tab.evaluate(ready)) {
          break;
        }
      } else {
        const programs = (await look()).programs.length;
        const since = performance.now() - quiet.since;
        if (programs !== quiet.programs) {
          quiet = { since: performance.now(), programs };
        } else if (programs > 0 && since > QUIET_MS) {
          break;
        } else if (programs === 0 && since > NOTHING_MS) {
          const buttons = await tab.getByRole("button").allInnerTexts();
          const shown = buttons.map((text) => text.trim()).filter(Boolean);
          const hint = shown.length
            ? `. Press one with --press: ${shown.slice(0, 8).join(", ")}`
            : "";
          throw new Error(`${page} draws nothing with WebGL 2${hint}`);
        }
      }
      await Bun.sleep(100);
    }
    const readyAfter = performance.now() - from;
    const settle = async (frames: number, least: number) => {
      const start = await look();
      const began = performance.now();
      for (;;) {
        await Bun.sleep(200);
        const now = await look();
        const enough = now.frames.length - start.frames.length >= frames;
        if (enough && performance.now() - began >= least) {
          return [start, now] as const;
        }
        if (performance.now() - from > timeout * 2000) {
          throw new Error(`${page} stopped drawing after it was ready`);
        }
      }
    };
    // The first frames still build and upload.
    await settle(MEASURED_FRAMES, 0);
    const [before, after] = await settle(MEASURED_FRAMES, MEASURED_MS);
    if (after.programs.length === 0) {
      throw new Error(`${page} does not draw with WebGL 2`);
    }
    const came = (await Promise.all(files)).filter((file) => file !== null);
    const names = modelNames(came);
    const measured = after.frames.slice(before.frames.length);
    return {
      page,
      programs: after.programs,
      ...perFrame(before, after, names),
      times: {
        ready: Math.round(readyAfter),
        programs: Math.round(after.programTime),
        uploads: Math.round(after.uploadTime),
        frame: measured.reduce((a, b) => a + b, 0) / Math.max(1, measured.length),
        longest: after.frames.toSorted((a, b) => b - a).slice(0, 3),
      },
    };
  } finally {
    await tab.close();
    await server?.stop(true);
  }
}

export async function pageCost(options: PageCostOptions): Promise<PageCostResult> {
  const from = performance.now();
  const result = (
    status: PageCostResult["status"],
    data: PageCostResult["data"],
    ...messages: string[]
  ): PageCostResult => ({
    schemaVersion: 1,
    operation: "page-cost",
    status,
    durationMs: Math.round(performance.now() - from),
    data,
    diagnostics: messages.map((message) => ({ message })),
  });
  const { chromium } = await import("playwright-core");
  let browser: Browser;
  try {
    browser = await chromium.launch({ args: FLAGS });
  } catch (error) {
    return result("unavailable", {}, `Chromium did not start: ${String(error).split("\n")[0]}`);
  }
  try {
    const cost = await costOf(browser, options.page, options);
    const against = options.against ? await costOf(browser, options.against, options) : null;
    return result("passed", { schemaVersion: "coding-tooling/page-cost/v1", cost, against });
  } catch (error) {
    return result("error", {}, error instanceof Error ? error.message : String(error));
  } finally {
    await browser.close();
  }
}
