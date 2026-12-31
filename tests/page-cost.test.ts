import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  type Counts,
  type PageCost,
  formatPageCost,
  modelNames,
  perFrame,
  probe,
} from "../src/page-cost.ts";

const gltf = (name: string, elements: number) =>
  JSON.stringify({
    meshes: [{ name, primitives: [{ indices: 0, attributes: { POSITION: 1 } }] }],
    accessors: [{ count: elements }, { count: 9 }],
  });

function tar(files: Record<string, string>): Buffer {
  const blocks = Object.entries(files).flatMap(([name, text]) => {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(Buffer.byteLength(text).toString(8).padStart(11, "0"), 124);
    const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
    body.write(text);
    return [header, body];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

test("page cost: models are named from loose files and from kits", () => {
  const folder = mkdtempSync(join(tmpdir(), "page-cost-"));
  writeFileSync(join(folder, "tree.gltf"), gltf("oak", 300));
  const kit = tar({
    "manifest.json": JSON.stringify({
      assets: [{ key: "side.stand", variant: "lod1", path: "scenes/a.gltf" }],
    }),
    "scenes/a.gltf": gltf("stand", 600),
  });
  writeFileSync(join(folder, "trackside.kit.tar.gz"), gzipSync(kit));
  const names = modelNames(folder);
  expect(names.get(300)).toEqual(["tree.gltf:oak"]);
  expect(names.get(600)).toEqual(["trackside:side.stand/lod1"]);
});

const counts = (frames: number, drawn: Counts["drawn"]): Counts => ({
  programs: [120, 31],
  programTime: 0,
  uploadTime: 0,
  frames: Array.from({ length: frames }, () => 16),
  drawn,
});

test("page cost: a frame's cost is what came between two looks", () => {
  const before = counts(10, { 300: [1000, 10, 10], 30: [100, 10, 10] });
  const after = counts(14, { 300: [1800, 18, 18], 30: [100, 10, 10], 600: [2000, 4, 10] });
  const { frames, triangles, draws, models } = perFrame(before, after, new Map([[600, ["stand"]]]));
  expect([frames, triangles, draws]).toEqual([4, 700, 3]);
  expect(models.map((model) => [model.elements, model.triangles, model.names])).toEqual([
    [600, 500, ["stand"]],
    [300, 200, []],
  ]);
});

test("page cost: the report says what got heavier", () => {
  const cost = (page: string, programs: number, triangles: number): PageCost => ({
    page,
    programs: Array.from({ length: programs }, () => 129),
    triangles,
    draws: 200,
    models: [{ elements: 600, triangles, draws: 1, copies: 10, names: ["stand", "house"] }],
    times: { ready: 9000, programs: 4000, uploads: 300, frame: 20, longest: [900] },
    frames: 9,
  });
  const text = formatPageCost({
    schemaVersion: "coding-tooling/page-cost/v1",
    cost: cost("new", 17, 813_000),
    against: cost("old", 12, 389_000),
  });
  expect(text).toMatch(/shader programs +17 +12 +\+5 \(\+42 %\)/);
  expect(text).toMatch(/triangles a frame +813k +389k +\+424k \(\+109 %\)/);
  expect(text).toMatch(/draws a frame +200 +200 +same/);
  expect(text).toContain("stand (or 1 other), 10 drawn");
});

test("page cost: the probe counts copies, strips and many draws in one call", () => {
  const calls: string[] = [];
  const noted = (name: string) => () => {
    calls.push(name);
  };
  const names = [
    "getProgramParameter",
    "getProgramInfoLog",
    "getShaderParameter",
    "getShaderInfoLog",
    "texImage2D",
    "texSubImage2D",
    "compressedTexSubImage2D",
    "bufferData",
    "bufferSubData",
    "drawElements",
    "drawRangeElements",
    "drawElementsInstanced",
    "drawArrays",
    "drawArraysInstanced",
    "linkProgram",
  ];
  class Context {}
  Object.assign(Context.prototype, Object.fromEntries(names.map((name) => [name, noted(name)])), {
    getAttachedShaders: () => [1, 2],
    getShaderSource: () => "x".repeat(1500),
    getExtension: () => ({
      multiDrawElementsWEBGL: noted("many"),
      multiDrawArraysWEBGL: noted("many"),
      multiDrawElementsInstancedWEBGL: noted("many"),
      multiDrawArraysInstancedWEBGL: noted("many"),
    }),
  });
  const page = globalThis as unknown as Record<string, unknown>;
  const given = {
    window: page,
    WebGL2RenderingContext: Context,
    requestAnimationFrame: () => 0,
  };
  const had = Object.keys(given).map((key) => [key, page[key]] as const);
  Object.assign(page, given);
  try {
    probe();
    type Calls = Record<string, (...args: unknown[]) => unknown>;
    const gl = new Context() as Calls;
    gl["linkProgram"]!({});
    gl["drawElementsInstanced"]!(4, 600, 0, 0, 10);
    gl["drawArrays"]!(5, 0, 4);
    const extension = gl["getExtension"]!("WEBGL_multi_draw") as Calls;
    extension["multiDrawElementsWEBGL"]!(4, [0, 30, 60], 1, 0, [], 0, 2);
    const seen = page["pageCostCounts"] as Counts;
    expect(seen.programs).toEqual([3]);
    expect(seen.drawn).toEqual({
      600: [2000, 1, 10],
      4: [2, 1, 1],
      30: [10, 1, 1],
      60: [20, 1, 1],
    });
    expect(calls).toEqual(["linkProgram", "drawElementsInstanced", "drawArrays", "many"]);
  } finally {
    delete page["pageCostCounts"];
    for (const [key, value] of had) {
      if (value === undefined) {
        delete page[key];
      } else {
        page[key] = value;
      }
    }
  }
});
