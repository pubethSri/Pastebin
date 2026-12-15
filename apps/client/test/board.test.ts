import { describe, expect, test } from "bun:test";
import { BOARD_HEIGHT, BOARD_WIDTH, type Block } from "@pastebin/protocol";
import { contains, decodeMove, keepInside, rectBetween, restoreBlocks } from "../src/lib/board";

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
    expect(rectBetween({ x: 10, y: 20 }, { x: 100, y: 80 })).toEqual(expected);
    expect(rectBetween({ x: 100, y: 80 }, { x: 10, y: 20 })).toEqual(expected);
    expect(rectBetween({ x: 100, y: 20 }, { x: 10, y: 80 })).toEqual(expected);
  });

  test("a click is not a selection", () => {
    expect(rectBetween({ x: 10, y: 20 }, { x: 12, y: 21 })).toBeNull();
  });

  test("a box dragged past the edge stops at it", () => {
    expect(keepInside({ x: -50, y: 5000, w: 100, h: 100 })).toEqual({ x: 0, y: BOARD_HEIGHT - 100, w: 100, h: 100 });
    expect(keepInside({ x: 5000, y: 10, w: 100, h: 100 }).x).toBe(BOARD_WIDTH - 100);
  });

  test("contains includes the edges", () => {
    const r = { x: 10, y: 10, w: 20, h: 20 };
    expect(contains(r, { x: 10, y: 30 })).toBe(true);
    expect(contains(r, { x: 31, y: 20 })).toBe(false);
  });

  test("a malformed move is skipped rather than thrown", () => {
    for (const bad of ["", "null", "{}", '{"r":[1,2],"to":null,"cut":1}']) expect(decodeMove(bad)).toBeNull();
  });
});
