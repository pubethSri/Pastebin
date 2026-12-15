import { describe, expect, test } from "bun:test";
import { BOARD_HEIGHT, BOARD_WIDTH } from "@pastebin/protocol";
import { planLayers, selfContained, toPixels, type Box, type PixelMove } from "../src/lib/render";

const box = (l: number, t: number, r: number, b: number): Box => ({ l, t, r, b });
const move = (at: number, from: Box, dx: number, dy: number, cut = true): PixelMove => ({ at, from, by: { dx, dy }, cut });

describe("planLayers", () => {
  const view = box(0, 0, 100, 100);

  test("a move within view needs nothing extra", () => {
    expect(planLayers(view, [move(0, box(10, 10, 30, 30), 40, 40)])).toHaveLength(1);
  });

  test("a move out of view needs nothing extra either", () => {
    expect(selfContained(view, move(0, box(10, 10, 30, 30), 500, 0))).toBe(true);
  });

  test("a move into view needs its source, and only the part that shows", () => {
    const plan = planLayers(view, [move(7, box(500, 0, 600, 50), -450, 0)])!;
    // It lands at 50–150, so only its left half is on screen.
    expect(plan.slice(1)).toEqual([{ box: box(500, 0, 550, 50), until: 7 }]);
  });

  test("a source that was itself moved there is followed back", () => {
    const plan = planLayers(view, [
      move(0, box(900, 900, 950, 950), -400, -400),
      move(1, box(500, 500, 550, 550), -500, -500),
    ])!;
    expect(plan.map((p) => p.box)).toContainEqual(box(900, 900, 950, 950));
  });

  test("it gives up rather than plan past the memory budget", () => {
    const huge = box(0, 0, 4000, 4000);
    expect(planLayers(huge, [move(0, box(5000, 0, 9000, 4000), -5000, 0)])).toBeNull();
  });

  test("at full view every move is self-contained, at awkward sizes too", () => {
    // A sliver of rounding here would put every replay on the slow path.
    for (const width of [375, 657, 1101, 2199]) {
      const whole = box(0, 0, width, Math.ceil((width * BOARD_HEIGHT) / BOARD_WIDTH));
      const scale = width / BOARD_WIDTH;
      for (const to of [[0, 0], [1, 1], [BOARD_WIDTH - 777, BOARD_HEIGHT - 555]] as Array<[number, number]>) {
        for (const from of [[BOARD_WIDTH - 777, BOARD_HEIGHT - 555], [3, 5]] as Array<[number, number]>) {
          const m = toPixels({ r: [from[0], from[1], 777, 555], to, cut: 1 }, 0, scale);
          expect(selfContained(whole, m)).toBe(true);
        }
      }
    }
  });

  /*
   * The property that matters, checked against the obvious implementation: for
   * random drawings and moves, replaying only the planned patches shows exactly
   * what replaying the entire board would. Cells stand in for pixels.
   */
  test("what it plans for is enough to get the view exactly right", () => {
    let seed = 42;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const SIZE = 60;
    type Grid = { box: Box; until: number; cells: Map<number, number> };
    const key = (x: number, y: number) => y * SIZE + x;
    const inside = (b: Box, x: number, y: number) => x >= b.l && x < b.r && y >= b.t && y < b.b;
    let patched = 0;

    for (let round = 0; round < 300; round++) {
      const steps = Array.from({ length: 14 }, (_, at) => {
        const w = 5 + random(20);
        const h = 5 + random(20);
        const l = random(SIZE - w);
        const t = random(SIZE - h);
        const area = box(l, t, l + w, t + h);
        if (random(2) === 0) return { paint: area, ink: at + 1 };
        return move(at, area, random(SIZE - w) - l, random(SIZE - h) - t, random(3) > 0);
      });
      const moves = steps.filter((s): s is PixelMove => "from" in s);

      const run = (grids: Grid[]) => {
        steps.forEach((step, at) => {
          const writable = grids.filter((g) => g.until > at);
          if ("paint" in step) {
            for (const g of writable)
              for (let y = step.paint.t; y < step.paint.b; y++)
                for (let x = step.paint.l; x < step.paint.r; x++) if (inside(g.box, x, y)) g.cells.set(key(x, y), step.ink);
            return;
          }
          const { from, by, cut } = step;
          const writes: Array<() => void> = [];
          for (const g of writable)
            for (let y = from.t; y < from.b; y++)
              for (let x = from.l; x < from.r; x++) {
                const [tx, ty] = [x + by!.dx, y + by!.dy];
                if (!inside(g.box, tx, ty)) continue;
                const origin = grids.find((o) => o.until >= at && inside(o.box, x, y));
                if (!origin) throw new Error("the plan is missing a source");
                const ink = origin.cells.get(key(x, y));
                if (ink) writes.push(() => g.cells.set(key(tx, ty), ink));
              }
          if (cut)
            for (const g of writable)
              for (let y = from.t; y < from.b; y++) for (let x = from.l; x < from.r; x++) if (inside(g.box, x, y)) g.cells.delete(key(x, y));
          for (const write of writes) write();
        });
        return grids[0]!.cells;
      };

      const window = box(20, 20, 38, 35);
      const plan = planLayers(window, moves);
      if (!plan) continue; // too many patches: the soft path takes over
      if (plan.length > 1) patched++;
      const partial = run(plan.map((p) => ({ ...p, cells: new Map() })));
      const whole = run([{ box: box(0, 0, SIZE, SIZE), until: Infinity, cells: new Map() }]);
      for (let y = window.t; y < window.b; y++)
        for (let x = window.l; x < window.r; x++) expect(partial.get(key(x, y))).toBe(whole.get(key(x, y)));
    }
    expect(patched).toBeGreaterThan(100); // it did exercise the interesting case
  });
});
