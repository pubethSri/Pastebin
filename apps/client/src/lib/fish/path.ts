/** The page fishdraw draws on. */
export const FISH_WIDTH = 500;
export const FISH_HEIGHT = 300;

/** The seed is also the caption under the fish, and past this it runs off the page. */
export const MAX_SEED_CHARS = 50;

/**
 * Polylines as one SVG path. A fish is up to 25,000 points, so it is worth
 * rounding: a tenth of a unit is finer than a pixel at the size it is shown.
 */
export function toPath(polylines: Array<Array<[number, number]>>): string {
  const round = (v: number) => Math.round(v * 10) / 10;
  return polylines.map((line) => `M${line.map(([x, y]) => `${round(x)} ${round(y)}`).join(" ")}`).join("");
}
