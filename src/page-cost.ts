// What a page asks of WebGL 2 until it is ready and in every frame after: shader programs, draws and
// triangles, by model where the page's own files name them. The counts of the same build are the same
// everywhere, so two builds can be compared by them; the times are those of this machine and only inform.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { gunzipSync } from "node:zlib";

/** Draws of one size: how many elements each has, what they add up to in a frame, and what they are. */
export type DrawnModel = {
  elements: number;
  triangles: number;
  draws: number;
  copies: number;
  names: string[];
};
export type PageCost = {
  page: string;
  /** Kilobytes of shader source of every program, in the order in which they were linked. */
  programs: number[];
  /** Triangles and draws of a frame once the page is ready. */
  triangles: number;
  draws: number;
  models: DrawnModel[];
  /** Milliseconds, on this machine. */
  times: { ready: number; programs: number; uploads: number; frame: number; longest: number[] };
  frames: number;
};
export type PageCostData = {
  schemaVersion: "coding-tooling/page-cost/v1";
  cost: PageCost;
  against: PageCost | null;
};

/** What the probe in the page has counted so far. */
export type Counts = {
  programs: number[];
  programTime: number;
  uploadTime: number;
  frames: number[];
  /** By elements in a draw: triangles, draws and copies. */
  drawn: Record<string, [triangles: number, draws: number, copies: number]>;
};

/**
 * Runs in the page before anything of its own: counts in `window.pageCostCounts` what is asked of WebGL 2.
 * It is sent there as text, so it may use nothing from outside.
 */
export function probe(): void {
  type Call = (...args: unknown[]) => unknown;
  const counts: Counts = {
    programs: [],
    programTime: 0,
    uploadTime: 0,
    frames: [],
    drawn: {},
  };
  (window as unknown as { pageCostCounts: Counts }).pageCostCounts = counts;
  const gl = WebGL2RenderingContext.prototype as unknown as Record<string, Call>;
  const around = (name: string, time: "programTime" | "uploadTime") => {
    const original = gl[name]!;
    gl[name] = function (this: unknown, ...args) {
      const from = performance.now();
      try {
        return original.apply(this, args);
      } finally {
        counts[time] += performance.now() - from;
      }
    };
  };
  const link = gl["linkProgram"]!;
  gl["linkProgram"] = function (this: WebGL2RenderingContext, program) {
    const shaders = this.getAttachedShaders(program as WebGLProgram) ?? [];
    const source = shaders.map((shader) => this.getShaderSource(shader)?.length ?? 0);
    counts.programs.push(Math.round(source.reduce((a, b) => a + b, 0) / 1000));
    return link.call(this, program);
  };
  // The first question about a program waits until it is built.
  for (const name of [
    "getProgramParameter",
    "getProgramInfoLog",
    "getShaderParameter",
    "getShaderInfoLog",
  ]) {
    around(name, "programTime");
  }
  for (const name of [
    "texImage2D",
    "texSubImage2D",
    "compressedTexSubImage2D",
    "bufferData",
    "bufferSubData",
  ]) {
    around(name, "uploadTime");
  }
  const TRIANGLES = 4,
    STRIP = 5,
    FAN = 6;
  const drew = (mode: number, elements: number, copies: number) => {
    const each =
      mode === TRIANGLES ? elements / 3 : mode === STRIP || mode === FAN ? elements - 2 : 0;
    const drawn = (counts.drawn[elements] ??= [0, 0, 0]);
    drawn[0] += Math.max(0, each) * copies;
    drawn[1] += 1;
    drawn[2] += copies;
  };
  // Where in the arguments the elements are, and how many copies; −1 for one.
  for (const [name, elements, copies] of [
    ["drawElements", 1, -1],
    ["drawRangeElements", 3, -1],
    ["drawElementsInstanced", 1, 4],
    ["drawArrays", 2, -1],
    ["drawArraysInstanced", 2, 3],
  ] as const) {
    const original = gl[name]!;
    gl[name] = function (this: unknown, ...args) {
      drew(args[0] as number, args[elements] as number, copies < 0 ? 1 : (args[copies] as number));
      return original.apply(this, args);
    };
  }
  // Many draws in one call (three.js' BatchedMesh).
  const extension = gl["getExtension"]!;
  const wrapped = new WeakSet<object>();
  gl["getExtension"] = function (this: unknown, name) {
    const got = extension.call(this, name) as Record<string, Call> | null;
    if (name === "WEBGL_multi_draw" && got && !wrapped.has(got)) {
      wrapped.add(got);
      for (const [call, first, total, each] of [
        ["multiDrawElementsWEBGL", 1, 6, -1],
        ["multiDrawArraysWEBGL", 3, 5, -1],
        ["multiDrawElementsInstancedWEBGL", 1, 8, 6],
        ["multiDrawArraysInstancedWEBGL", 3, 7, 5],
      ] as const) {
        const original = got[call]!;
        got[call] = (...args) => {
          const sizes = args[first] as ArrayLike<number>,
            from = args[first + 1] as number;
          for (let i = 0; i < (args[total] as number); i += 1) {
            const copies =
              each < 0 ? 1 : (args[each] as ArrayLike<number>)[(args[each + 1] as number) + i]!;
            drew(args[0] as number, sizes[from + i]!, copies);
          }
          return original.apply(got, args);
        };
      }
    }
    return got;
  };
  let last = performance.now();
  const tick = () => {
    const now = performance.now();
    counts.frames.push(Math.round(now - last));
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

type Gltf = {
  meshes?: {
    name?: string;
    primitives: { indices?: number; attributes: Record<string, number> }[];
  }[];
  accessors?: { count: number }[];
};

function gltfOf(name: string, bytes: Buffer): Gltf | null {
  if (name.endsWith(".gltf")) {
    return JSON.parse(bytes.toString("utf8")) as Gltf;
  }
  if (name.endsWith(".glb") && bytes.toString("latin1", 0, 4) === "glTF") {
    return JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12))) as Gltf;
  }
  return null;
}

function* tarFiles(tar: Buffer): Generator<[string, Buffer]> {
  const text = (at: number, long: number) =>
    tar.toString("utf8", at, at + long).replace(/\0.*$/s, "");
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const size = Number.parseInt(text(at + 124, 12).trim() || "0", 8);
    const folder = text(at + 345, 155);
    yield [(folder ? `${folder}/` : "") + text(at, 100), tar.subarray(at + 512, at + 512 + size)];
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

/**
 * What the models among a page's files are called, by how many elements a draw of them has. glTF files
 * are read as they are or from `.tar` and `.tar.gz` archives; in a kit of asset-tooling the manifest
 * gives the names. Two models may have the same number.
 */
export function modelNames(folder: string): Map<number, string[]> {
  const names = new Map<number, string[]>();
  const add = (gltf: Gltf | null, called: string) => {
    for (const mesh of gltf?.meshes ?? []) {
      for (const primitive of mesh.primitives) {
        const accessor = primitive.indices ?? primitive.attributes["POSITION"];
        const elements = accessor === undefined ? undefined : gltf?.accessors?.[accessor]?.count;
        if (elements === undefined) {
          continue;
        }
        const one = called.endsWith(":") ? called + (mesh.name ?? "mesh") : called;
        const all = names.get(elements) ?? [];
        if (!all.includes(one)) {
          names.set(elements, [...all, one]);
        }
      }
    }
  };
  const read = (path: string) => {
    const file = relative(folder, path);
    if (/\.(gltf|glb)$/.test(path)) {
      add(gltfOf(path, readFileSync(path)), `${file}:`);
    } else if (/\.(tar|tar\.gz|tgz)$/.test(path)) {
      const bytes = readFileSync(path);
      const files = new Map(tarFiles(path.endsWith(".tar") ? bytes : gunzipSync(bytes)));
      const kit = basename(path).replace(/(\.kit)?\.(tar|tar\.gz|tgz)$/, "");
      const manifest = files.get("manifest.json");
      const assets = manifest
        ? ((JSON.parse(manifest.toString("utf8")) as { assets?: Record<string, string>[] })
            .assets ?? [])
        : [];
      const listed = new Map(assets.map((asset) => [asset["path"], asset]));
      for (const [name, inner] of files) {
        const asset = listed.get(name);
        const called = asset ? `${asset["key"]}/${asset["variant"]}` : `${name}:`;
        add(gltfOf(name, inner), `${kit}:${called}`);
      }
    }
  };
  const walk = (at: string) => {
    for (const entry of readdirSync(at)) {
      const path = join(at, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else {
        read(path);
      }
    }
  };
  walk(folder);
  return names;
}

/** What lies between two looks at the counts, for each frame, the heaviest first. */
export function perFrame(
  before: Counts,
  after: Counts,
  names: ReadonlyMap<number, string[]>,
): { frames: number; triangles: number; draws: number; models: DrawnModel[] } {
  const frames = Math.max(1, after.frames.length - before.frames.length);
  const models = Object.entries(after.drawn).map(([key, now]) => {
    const then = before.drawn[key] ?? [0, 0, 0];
    const [triangles, draws, copies] = now.map((value, i) => (value - then[i]!) / frames);
    const elements = Number(key);
    return {
      elements,
      triangles: triangles!,
      draws: draws!,
      copies: copies!,
      names: names.get(elements) ?? [],
    };
  });
  const drawn = models.filter((model) => model.draws > 0);
  drawn.sort((a, b) => b.triangles - a.triangles);
  const sum = (of: "triangles" | "draws") =>
    Math.round(drawn.reduce((whole, model) => whole + model[of], 0));
  return { frames, triangles: sum("triangles"), draws: sum("draws"), models: drawn };
}

const thousands = (value: number) =>
  value >= 1000 ? `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k` : value.toFixed(0);
const signed = (now: number, then: number) => {
  const by = now - then;
  if (Math.abs(by) < 0.5) {
    return "same";
  }
  const share =
    then > 0 ? ` (${by > 0 ? "+" : "−"}${Math.abs((by / then) * 100).toFixed(0)} %)` : "";
  return `${by > 0 ? "+" : "−"}${thousands(Math.abs(by))}${share}`;
};

function named(model: DrawnModel): string {
  const [first, ...more] = model.names;
  if (!first) {
    return `unnamed, ${model.elements} elements`;
  }
  return more.length ? `${first} (or ${more.length} other${more.length > 1 ? "s" : ""})` : first;
}

const row = (what: string, now: number, then?: number) =>
  `  ${what.padEnd(22)}${thousands(now).padStart(8)}${
    then === undefined ? "" : `${thousands(then).padStart(10)}  ${signed(now, then)}`
  }`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The report for people, with the heaviest `most` models. */
export function formatPageCost({ cost, against }: PageCostData, most = 12): string {
  const lines = [
    `${cost.page}${against ? ` against ${against.page}` : ""}`,
    row("shader programs", cost.programs.length, against?.programs.length),
    row("triangles a frame", cost.triangles, against?.triangles),
    row("draws a frame", cost.draws, against?.draws),
    "",
    "The heaviest models of a frame:",
  ];
  const then = new Map(
    against?.models.map((model) => [model.names[0] ?? `${model.elements}`, model.triangles]),
  );
  for (const model of cost.models.slice(0, most)) {
    const before = then.get(model.names[0] ?? `${model.elements}`) ?? 0;
    const change = against ? `  ${before ? signed(model.triangles, before) : "new"}` : "";
    lines.push(
      `  ${thousands(model.triangles).padStart(8)}  ${named(model)}, ${model.copies.toFixed(0)} drawn${change}`,
    );
  }
  const times = ({ times: of }: PageCost) =>
    `ready after ${seconds(of.ready)}, ${seconds(of.programs)} of it for shader programs and ${seconds(of.uploads)} for uploads; ${of.frame.toFixed(0)} ms a frame, the longest ${of.longest.join(", ")} ms`;
  lines.push("", `On this machine: ${times(cost)}.`);
  if (against) {
    lines.push(`Against:         ${times(against)}.`);
  }
  return lines.join("\n");
}
