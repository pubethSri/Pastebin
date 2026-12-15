import { describe, expect, test } from "bun:test";
import { main } from "../src/lib/fish/fishdraw.js";
import { FISH_HEIGHT, FISH_WIDTH, MAX_SEED_CHARS, toPath } from "../src/lib/fish/path";

const hash = (value: unknown) => Bun.hash(JSON.stringify(value)).toString(36);

describe("fish", () => {
  // Out of the box the second fish for a seed differs from the first, because
  // the noise table from the first is still around.
  test("a seed always gives the same fish, whatever was drawn before it", () => {
    const first = hash(main("Lazy Merlin"));
    main("Keen Ishtar");
    expect(hash(main("Lazy Merlin"))).toBe(first);
  });

  test("different seeds give different fish", () => {
    expect(hash(main("Lazy Merlin"))).not.toBe(hash(main("Lazy Merlim")));
  });

  test("any name someone might have draws something, on the page", () => {
    for (const seed of ["a", "ปลาทอง", "🐟", "123", "m".repeat(MAX_SEED_CHARS), "W".repeat(MAX_SEED_CHARS)]) {
      const points = main(seed).flat();
      expect(points.length).toBeGreaterThan(100);
      for (const [x, y] of points) {
        if (!(x >= 0 && x <= FISH_WIDTH && y >= 0 && y <= FISH_HEIGHT)) throw new Error(`${seed}: ${x},${y} is off the page`);
      }
    }
  });

  test("a path is one subpath per line, rounded", () => {
    expect(toPath([[[1, 2], [3.14159, 4]], [[5, 6], [7, 8.25]]])).toBe("M1 2 3.1 4M5 6 7 8.3");
    expect(toPath([])).toBe("");
  });
});
