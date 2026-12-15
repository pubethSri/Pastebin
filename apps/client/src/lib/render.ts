import { BOARD_HEIGHT, BOARD_WIDTH, type Move } from "@pastebin/protocol";
import type { Step } from "./board";
import { curveBetween, widthAt, type Point, type View } from "./stroke";

/**
 * Replaying a board onto a canvas, at any zoom.
 *
 * Strokes are geometry, so zooming in redraws them sharp. A move is the awkward
 * one: it copies *pixels*, and zoomed in, the pixels it copies may come from a
 * part of the board that isn't on screen. So before replaying, `planLayers`
 * works out which off-screen patches will be needed, and those are replayed on
 * the side, at the same zoom, just for the move to copy from.
 *
 * All of it is in whole device pixels, measured from the board's top left
 * corner at the current zoom. Copying to a fractional position would resample
 * the drawing, and each further move of the same thing would blur it again.
 */

/** A box in device pixels. */
export interface Box {
  l: number;
  t: number;
  r: number;
  b: number;
}

const intersect = (a: Box, b: Box): Box | null => {
  const box = { l: Math.max(a.l, b.l), t: Math.max(a.t, b.t), r: Math.min(a.r, b.r), b: Math.min(a.b, b.b) };
  return box.l < box.r && box.t < box.b ? box : null;
};
const covers = (outer: Box, inner: Box): boolean =>
  outer.l <= inner.l && outer.t <= inner.t && outer.r >= inner.r && outer.b >= inner.b;
const shift = (box: Box, dx: number, dy: number): Box => ({
  l: box.l + dx,
  t: box.t + dy,
  r: box.r + dx,
  b: box.b + dy,
});
const area = (box: Box): number => (box.r - box.l) * (box.b - box.t);

/** A move in device pixels. `dx, dy` is how far it carries things; null when it only deletes. */
export interface PixelMove {
  /** Which step of the replay this is. */
  at: number;
  from: Box;
  by: { dx: number; dy: number } | null;
  /** Whether the originals go. False for a duplicate. */
  cut: boolean;
}

export function toPixels(move: Move, at: number, scale: number): PixelMove {
  const px = (units: number) => Math.round(units * scale);
  const [x, y, w, h] = move.r;
  const from = {
    l: px(x),
    t: px(y),
    // Floored at the far edges: rounding up there would ask for a sliver of
    // pixels beyond the edge of the board, which nothing can supply.
    r: Math.min(px(x + w), Math.floor(BOARD_WIDTH * scale)),
    b: Math.min(px(y + h), Math.floor(BOARD_HEIGHT * scale)),
  };
  const by = move.to && { dx: px(move.to[0]) - from.l, dy: px(move.to[1]) - from.t };
  return { at, from, by, cut: move.cut === 1 };
}

/**
 * One patch of the board being replayed. `until` is the step it was wanted for:
 * after that nothing keeps it correct, so nothing may read it.
 */
export interface Patch {
  box: Box;
  until: number;
}

/**
 * Off-screen pixels worth replaying on the side, in total. About 48 MB of
 * canvas, which an iPad will tolerate; `replay` settles for a softer picture
 * rather than go past it.
 */
const PATCH_BUDGET = 12_000_000;
const MAX_PATCHES = 16;

/**
 * Which patches have to be replayed for `view` to come out right.
 *
 * Worked out backwards, because need flows backwards: the last move needs its
 * source as it was just before that move, and that patch may in turn have been
 * filled by an earlier one. Null when it adds up to more than the budget.
 */
export function planLayers(view: Box, moves: PixelMove[]): Patch[] | null {
  const patches: Patch[] = [{ box: view, until: Infinity }];
  let spent = 0;

  for (let i = moves.length - 1; i >= 0; i--) {
    const { at, from, by } = moves[i]!;
    if (!by) continue;
    for (const patch of patches.slice()) {
      const landing = intersect(patch.box, shift(from, by.dx, by.dy));
      if (!landing) continue;
      const source = shift(landing, -by.dx, -by.dy);
      if (patches.some((p) => covers(p.box, source))) continue;
      patches.push({ box: source, until: at });
      spent += area(source);
      if (spent > PATCH_BUDGET || patches.length > MAX_PATCHES) return null;
    }
  }
  return patches;
}

/** Whether a move can be replayed from what is on screen alone. */
export const selfContained = (view: Box, move: PixelMove): boolean => planLayers(view, [move])?.length === 1;

/* ---------------------------------- steps --------------------------------- */

/** A picture ready to draw, or null while it is loading or if it never will. */
export type Pictures = (mediaId: string) => CanvasImageSource | null;

/** Pieces a tapering segment is split into. Past this the steps are invisible. */
const MAX_TAPER_STEPS = 48;
/** Pieces a curved segment is split into when pressure rules out a real curve. */
const CURVE_STEPS = 6;

/** One straight segment, stepping through widths when pressure changes along it. */
export function paintSegment(ctx: CanvasRenderingContext2D, width: number, a: Point, b: Point): void {
  const from = widthAt(width, a.z);
  const to = widthAt(width, b.z);
  // A canvas line has one width, so a taper is several short lines. Round caps
  // hide the joins, and a unit per step is below what the eye picks out.
  const steps = Math.max(1, Math.min(MAX_TAPER_STEPS, Math.ceil(Math.abs(to - from))));
  for (let i = 0; i < steps; i++) {
    const start = i / steps;
    const end = (i + 1) / steps;
    ctx.lineWidth = from + (to - from) * ((start + end) / 2);
    ctx.beginPath();
    ctx.moveTo(a.x + (b.x - a.x) * start, a.y + (b.y - a.y) * start);
    ctx.lineTo(a.x + (b.x - a.x) * end, a.y + (b.y - a.y) * end);
    ctx.stroke();
  }
}

/** A tap. A zero-length line doesn't reliably paint even with a round cap. */
export function paintDot(ctx: CanvasRenderingContext2D, width: number, p: Point): void {
  ctx.beginPath();
  ctx.arc(p.x, p.y, widthAt(width, p.z) / 2, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * The eraser is a stroke like any other, drawn `destination-out`.
 *
 * That is why the canvas is never filled with a background colour — the paper
 * colour is CSS behind a transparent canvas, so erasing punches through to it
 * and reads exactly like erasing. Fill the canvas and you get a hole through
 * the card instead.
 */
export function arm(ctx: CanvasRenderingContext2D, color: string, eraser: boolean): void {
  ctx.globalCompositeOperation = eraser ? "destination-out" : "source-over";
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
}

export function paintPoints(ctx: CanvasRenderingContext2D, width: number, points: Point[]): void {
  if (points.length === 1) return paintDot(ctx, width, points[0]!);

  if (points[0]?.z === undefined) {
    // No pressure, so one width throughout: a single path.
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(points[0]!.x, points[0]!.y);
    for (let i = 0; i < points.length - 1; i++) {
      const [c1, c2] = curveBetween(points, i);
      const end = points[i + 1]!;
      ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, end.x, end.y);
    }
    ctx.stroke();
    return;
  }

  // Width varies along the line, which a path can't do, so the same curve is
  // walked in short straight pieces.
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const [c1, c2] = curveBetween(points, i);
    let previous = a;
    for (let k = 1; k <= CURVE_STEPS; k++) {
      const t = k / CURVE_STEPS;
      const s = 1 - t;
      const along = (p0: number, p1: number, p2: number, p3: number) =>
        s * s * s * p0 + 3 * s * s * t * p1 + 3 * s * t * t * p2 + t * t * t * p3;
      const next: Point = { x: along(a.x, c1.x, c2.x, b.x), y: along(a.y, c1.y, c2.y, b.y) };
      if (a.z !== undefined && b.z !== undefined) next.z = a.z + (b.z - a.z) * t;
      paintSegment(ctx, width, previous, next);
      previous = next;
    }
  }
}

interface Layer extends Patch {
  ctx: CanvasRenderingContext2D;
}

/** Everything but moves, which need to see more than one layer. */
function paintStep(layer: Layer, step: Exclude<Step, { kind: "move" }>, scale: number, pictures: Pictures): void {
  const { ctx, box } = layer;
  const { x, y, w, h } = step.box;
  const extent = { l: x * scale, t: y * scale, r: (x + w) * scale, b: (y + h) * scale };
  if (!intersect(box, extent)) return;

  if (step.kind === "stroke") {
    arm(ctx, step.color, step.eraser);
    paintPoints(ctx, step.width, step.points);
    return;
  }
  ctx.globalCompositeOperation = "source-over";
  const picture = pictures(step.mediaId);
  if (picture) {
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(picture, x, y, w, h);
  } else {
    // Still on its way: hold its place, so it doesn't look like nothing's there.
    ctx.fillStyle = "#e5e4e0";
    ctx.fillRect(x, y, w, h);
  }
}

function scratch(width: number, height: number): CanvasRenderingContext2D {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext("2d")!;
}

/** Gives the pixels back now. iPadOS counts them until the canvas is collected. */
function discard(ctx: CanvasRenderingContext2D): void {
  ctx.canvas.width = 0;
  ctx.canvas.height = 0;
}

/** Lifts the box's pixels, blanks where they were, and puts them down at the destination. */
function paintMove(layers: Layer[], move: PixelMove): void {
  const { at, from, by } = move;
  const writable = layers.filter((layer) => layer.until > at);

  // Everything is lifted before anything is blanked: the two boxes may overlap,
  // and one layer's source may be another's to clear.
  const lifted: Array<{ layer: Layer; landing: Box; pixels: CanvasRenderingContext2D }> = [];
  if (by) {
    for (const layer of writable) {
      const landing = intersect(layer.box, shift(from, by.dx, by.dy));
      if (!landing) continue;
      const source = shift(landing, -by.dx, -by.dy);
      const origin = layers.find((other) => other.until >= at && covers(other.box, source));
      if (!origin) continue;
      const width = source.r - source.l;
      const height = source.b - source.t;
      const pixels = scratch(width, height);
      const left = source.l - origin.box.l;
      const top = source.t - origin.box.t;
      pixels.drawImage(origin.ctx.canvas, left, top, width, height, 0, 0, width, height);
      lifted.push({ layer, landing, pixels });
    }
  }

  const raw = (ctx: CanvasRenderingContext2D, paint: () => void) => {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    paint();
    ctx.restore();
  };
  if (move.cut) {
    for (const { ctx, box } of writable) {
      const gone = intersect(box, from);
      if (gone) raw(ctx, () => ctx.clearRect(gone.l - box.l, gone.t - box.t, gone.r - gone.l, gone.b - gone.t));
    }
  }
  for (const { layer, landing, pixels } of lifted) {
    const { ctx, box } = layer;
    raw(ctx, () => ctx.drawImage(pixels.canvas, landing.l - box.l, landing.t - box.t));
    discard(pixels);
  }
}

/* --------------------------------- replays -------------------------------- */

/** Device pixels per board unit, for a canvas showing this much of the board. */
export const scaleOf = (canvas: HTMLCanvasElement, view: View): number => (canvas.width / BOARD_WIDTH) * view.zoom;

/** The part of the board a canvas is showing, in device pixels. */
export function viewBox(canvas: HTMLCanvasElement, view: View): Box {
  const scale = scaleOf(canvas, view);
  const l = Math.round(view.x * scale);
  const t = Math.round(view.y * scale);
  return { l, t, r: l + canvas.width, b: t + canvas.height };
}

/** Points a context at its part of the board, so it can be drawn on in board units. */
export function aim(ctx: CanvasRenderingContext2D, box: Box, scale: number): void {
  ctx.setTransform(scale, 0, 0, scale, -box.l, -box.t);
}

export function wipe(ctx: CanvasRenderingContext2D): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.restore();
}

/**
 * Adds one step to a canvas that is already up to date. False if it can't be
 * done from what is on screen, in which case nothing was painted and only a
 * `replay` will do.
 */
export function append(ctx: CanvasRenderingContext2D, view: View, step: Step, pictures: Pictures): boolean {
  const scale = scaleOf(ctx.canvas, view);
  const layer: Layer = { ctx, box: viewBox(ctx.canvas, view), until: Infinity };
  aim(ctx, layer.box, scale);
  if (step.kind !== "move") {
    paintStep(layer, step, scale, pictures);
    return true;
  }
  const move = toPixels(step.move, 0, scale);
  if (!selfContained(layer.box, move)) return false;
  paintMove([layer], move);
  return true;
}

/** Wipes a canvas and paints the whole board on it, as seen from `view`. */
export function replay(ctx: CanvasRenderingContext2D, view: View, steps: Step[], pictures: Pictures): void {
  const scale = scaleOf(ctx.canvas, view);
  const box = viewBox(ctx.canvas, view);
  const moves: PixelMove[] = [];
  steps.forEach((step, i) => {
    if (step.kind === "move") moves.push(toPixels(step.move, i, scale));
  });

  wipe(ctx);
  const plan = planLayers(box, moves);
  if (!plan) return replaySoft(ctx, box, scale, steps, pictures);

  const layers: Layer[] = plan.map((patch, i) => {
    const target = i === 0 ? ctx : scratch(patch.box.r - patch.box.l, patch.box.b - patch.box.t);
    aim(target, patch.box, scale);
    return { ...patch, ctx: target };
  });

  let next = 0;
  steps.forEach((step, i) => {
    if (step.kind === "move") return paintMove(layers, moves[next++]!);
    for (const layer of layers) if (layer.until > i) paintStep(layer, step, scale, pictures);
  });
  for (const layer of layers.slice(1)) discard(layer.ctx);
}

/**
 * For a board shuffled around so much that following every patch would take
 * more memory than a tablet has: replay all of it, small, and enlarge the part
 * in view. Always right, just less sharp.
 */
function replaySoft(ctx: CanvasRenderingContext2D, box: Box, scale: number, steps: Step[], pictures: Pictures): void {
  const reduced = Math.min(scale, Math.sqrt(PATCH_BUDGET / (BOARD_WIDTH * BOARD_HEIGHT)));
  const whole = scratch(Math.ceil(BOARD_WIDTH * reduced), Math.ceil(BOARD_HEIGHT * reduced));
  // One canvas showing the whole board covers every move, so this can't recurse.
  replay(whole, { zoom: 1, x: 0, y: 0 }, steps, pictures);

  const ratio = (whole.canvas.width / BOARD_WIDTH) / scale;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.imageSmoothingQuality = "high";
  const { width, height } = ctx.canvas;
  ctx.drawImage(whole.canvas, box.l * ratio, box.t * ratio, width * ratio, height * ratio, 0, 0, width, height);
  ctx.restore();
  discard(whole);
}
