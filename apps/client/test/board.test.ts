import { describe, expect, test } from "bun:test";
import { BOARD_HEIGHT, BOARD_WIDTH, MAX_ZOOM, type Block } from "@pastebin/protocol";
import {
  clampView,
  contains,
  keepInside,
  parseStep,
  placePicture,
  rectBetween,
  resizeTo,
  restoreBlocks,
  zoomView,
} from "../src/lib/board";

const block = (id: string) => ({ id }) as Block;
const ids = (blocks: Block[]) => blocks.map((b) => b.id).join("");

describe("restoreBlocks", () => {
  const on = (s: string) => [...s].map(block);

  test("blocks go back where they were, not on the end", () => {
    expect(ids(restoreBlocks(on("ac"), [{ block: block("b"), after: "a" }]))).toBe("abc");
  });

  test("the first block can come back", () => {
    expect(ids(restoreBlocks(on("bc"), [{ block: block("a"), after: null }]))).toBe("abc");
  });

  test("neighbours come back in order, each following the one before", () => {
    const returning = [
      { block: block("a"), after: null },
      { block: block("b"), after: "a" },
      { block: block("d"), after: "c" },
      { block: block("e"), after: "d" },
    ];
    expect(ids(restoreBlocks(on("cf"), returning))).toBe("abcdef");
  });

  test("an empty board can be filled again", () => {
    const returning = [
      { block: block("a"), after: null },
      { block: block("b"), after: "a" },
    ];
    expect(ids(restoreBlocks([], returning))).toBe("ab");
  });
});

describe("selections", () => {
  test("a box is the same whichever corner it was dragged from", () => {
    const expected = { x: 10, y: 20, w: 90, h: 60 };
    expect(rectBetween({ x: 10, y: 20 }, { x: 100, y: 80 }, 6)).toEqual(expected);
    expect(rectBetween({ x: 100, y: 80 }, { x: 10, y: 20 }, 6)).toEqual(expected);
    expect(rectBetween({ x: 100, y: 20 }, { x: 10, y: 80 }, 6)).toEqual(expected);
  });

  test("a click is not a selection", () => {
    expect(rectBetween({ x: 10, y: 20 }, { x: 12, y: 21 }, 6)).toBeNull();
  });

  test("a box dragged past the edge stops at it", () => {
    expect(keepInside({ x: -50, y: 9000, w: 100, h: 100 })).toEqual({ x: 0, y: BOARD_HEIGHT - 100, w: 100, h: 100 });
    expect(keepInside({ x: 9000, y: 10, w: 100, h: 100 }).x).toBe(BOARD_WIDTH - 100);
  });

  test("contains includes the edges", () => {
    const r = { x: 10, y: 10, w: 20, h: 20 };
    expect(contains(r, { x: 10, y: 30 })).toBe(true);
    expect(contains(r, { x: 31, y: 20 })).toBe(false);
  });
});

describe("pictures", () => {
  const onBoard = (r: { x: number; y: number; w: number; h: number }) =>
    r.x >= 0 && r.y >= 0 && r.x + r.w <= BOARD_WIDTH && r.y + r.h <= BOARD_HEIGHT;

  test("a small one keeps its size and lands in the middle of the view", () => {
    const r = placePicture(100, 50, { zoom: 2, x: 3200, y: 2400 }, 4);
    expect(r).toEqual({ x: 3200 + 1600 - 200, y: 2400 + 1200 - 100, w: 400, h: 200 });
  });

  test("a huge one is shrunk to fit, in proportion", () => {
    const r = placePicture(8000, 1000, { zoom: 1, x: 0, y: 0 }, 6);
    expect(r.w / r.h).toBeCloseTo(8, 1);
    expect(r.w).toBeLessThanOrEqual(BOARD_WIDTH * 0.6);
  });

  test("resizing keeps the shape and never leaves the board", () => {
    const r = { x: 5000, y: 4000, w: 800, h: 400 };
    for (const corner of [{ x: 5400, y: 4100 }, { x: 99999, y: 99999 }, { x: 0, y: 0 }, { x: 5010, y: 4790 }]) {
      const next = resizeTo(r, corner, 50);
      expect(onBoard(next)).toBe(true);
      expect(next.w / next.h).toBeCloseTo(2, 1);
      expect([next.x, next.y]).toEqual([r.x, r.y]);
      expect(Number.isInteger(next.w) && Number.isInteger(next.h)).toBe(true);
    }
  });
});

describe("zooming", () => {
  const whole = { zoom: 1, x: 0, y: 0 };

  test("what is under the pointer stays under it", () => {
    const spot = { x: 0.3, y: 0.7 };
    const under = (v: typeof whole) => [v.x + (spot.x * BOARD_WIDTH) / v.zoom, v.y + (spot.y * BOARD_HEIGHT) / v.zoom];
    const closer = zoomView(whole, 2, spot);
    expect(closer.zoom).toBe(2);
    expect(under(closer)[0]!).toBeCloseTo(under(whole)[0]!);
    expect(under(closer)[1]!).toBeCloseTo(under(whole)[1]!);
  });

  test("a pinch that drifts carries the board with it", () => {
    const view = { zoom: 2, x: 1600, y: 1200 };
    const next = zoomView(view, 2, { x: 0.5, y: 0.5 }, { x: 0.6, y: 0.5 });
    expect(next.x).toBeCloseTo(1600 - 0.1 * (BOARD_WIDTH / 2));
    expect(next.y).toBeCloseTo(1200);
  });

  test("it stops at the limits and at the edges", () => {
    expect(zoomView(whole, 99, { x: 0.5, y: 0.5 }).zoom).toBe(MAX_ZOOM);
    expect(zoomView({ zoom: 3, x: 900, y: 900 }, 0.1, { x: 0.5, y: 0.5 })).toEqual(whole);
    expect(clampView({ zoom: 2, x: -50, y: 99999 })).toEqual({ zoom: 2, x: 0, y: BOARD_HEIGHT / 2 });
  });
});

describe("parseStep", () => {
  const of = (kind: string, text: string, media: unknown = null) =>
    parseStep({ kind, text, media, authorColor: "#123456" } as unknown as Block);

  test("each kind of block becomes its step", () => {
    expect(of("stroke", '{"w":12,"e":0,"p":[100,100,200,300]}')).toMatchObject({ kind: "stroke", color: "#123456", width: 12 });
    expect(of("move", '{"r":[0,0,10,10],"to":[50,50],"cut":1}')).toMatchObject({ kind: "move" });
    expect(of("image", '{"r":[1,2,30,40]}', { id: "m" })).toEqual({
      kind: "image",
      mediaId: "m",
      box: { x: 1, y: 2, w: 30, h: 40 },
    });
  });

  test("a stroke's box has room for the ink, not just the points", () => {
    const step = of("stroke", '{"w":60,"e":0,"p":[100,100,200,300]}');
    if (step?.kind !== "stroke") throw new Error("expected a stroke");
    expect(step.box.x).toBeLessThanOrEqual(70);
    expect(step.box.x + step.box.w).toBeGreaterThanOrEqual(230);
  });

  test("a malformed block is skipped rather than thrown", () => {
    for (const bad of ["", "null", "{}", '{"r":[1,2],"to":null,"cut":1}']) {
      for (const kind of ["stroke", "move", "image"]) expect(of(kind, bad, { id: "m" })).toBeNull();
    }
  });
});
