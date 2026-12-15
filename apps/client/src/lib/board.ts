import { BOARD_HEIGHT, BOARD_WIDTH, MoveSchema, type Block, type Move } from "@pastebin/protocol";
import { decode, widthAt, type Point } from "./stroke";

/**
 * Painting a board, and the geometry of a selection on it.
 *
 * A board is a list of steps replayed in order: draw this, erase that, take
 * this box and put it there. Everything here is one of those steps or the
 * arithmetic behind one; what is on screen at any moment is DrawView's business.
 */

/** The parts of a block that painting needs, so an unsent stroke can be painted too. */
export type BoardItem = Pick<Block, "kind" | "text" | "authorColor">;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/* -------------------------------- painting ------------------------------- */

/** Pieces a tapering segment is split into. Past this the steps are invisible. */
const MAX_TAPER_STEPS = 24;

/** One segment, stepping through widths when pressure changes along it. */
export function paintSegment(ctx: CanvasRenderingContext2D, width: number, a: Point, b: Point): void {
  const from = widthAt(width, a.z);
  const to = widthAt(width, b.z);
  // A canvas line has one width, so a taper is several short lines. Round caps
  // hide the joins, and half a unit per step is below what the eye picks out.
  const steps = Math.max(1, Math.min(MAX_TAPER_STEPS, Math.ceil(Math.abs(to - from) / 0.5)));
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

  if (points[0]?.z !== undefined) {
    for (let i = 1; i < points.length; i++) paintSegment(ctx, width, points[i - 1]!, points[i]!);
    return;
  }
  // No pressure, so one width throughout: a single path, as it always was.
  ctx.lineWidth = width;
  ctx.beginPath();
  points.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.stroke();
}

/**
 * Replays a move: lifts the box's pixels, blanks where they were, and puts them
 * down again at the destination.
 *
 * Works in whole device pixels. Copying to a fractional position would resample
 * the drawing, and each further move of the same thing would blur it again.
 */
export function paintMove(ctx: CanvasRenderingContext2D, move: Move): void {
  const { canvas } = ctx;
  const scale = canvas.width / BOARD_WIDTH;
  const px = (units: number) => Math.round(units * scale);
  const [x, y, w, h] = move.r;
  const left = px(x);
  const top = px(y);
  const width = Math.min(canvas.width, px(x + w)) - left;
  const height = Math.min(canvas.height, px(y + h)) - top;
  if (width <= 0 || height <= 0) return;

  let lifted: HTMLCanvasElement | null = null;
  if (move.to) {
    // Via a second canvas, because the two boxes may overlap and blanking the
    // first would take a bite out of what is about to be put down.
    lifted = document.createElement("canvas");
    lifted.width = width;
    lifted.height = height;
    lifted.getContext("2d")!.drawImage(canvas, left, top, width, height, 0, 0, width, height);
  }

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  if (move.cut) ctx.clearRect(left, top, width, height);
  if (lifted && move.to) ctx.drawImage(lifted, px(move.to[0]), px(move.to[1]));
  ctx.restore();
}

export function paintItem(ctx: CanvasRenderingContext2D, item: BoardItem): void {
  if (item.kind === "move") {
    const move = decodeMove(item.text);
    if (move) paintMove(ctx, move);
    return;
  }
  const stroke = decode(item.text);
  if (!stroke || stroke.points.length === 0) return;
  arm(ctx, item.authorColor, stroke.eraser);
  paintPoints(ctx, stroke.width, stroke.points);
}

/** Unpacks a stored move. Null for anything malformed rather than throwing. */
export function decodeMove(json: string): Move | null {
  try {
    const parsed = MoveSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/* ------------------------------- selections ------------------------------ */

/** The box between two corners, whichever way it was dragged. Null if too small to mean it. */
export function rectBetween(a: Point, b: Point): Rect | null {
  const rect = {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
  return rect.w < 6 || rect.h < 6 ? null : rect;
}

export const contains = (r: Rect, p: Point): boolean =>
  p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;

/** Slides a box back inside the board, so nothing can be moved off the edge and lost. */
export function keepInside(r: Rect): Rect {
  return {
    ...r,
    x: Math.max(0, Math.min(BOARD_WIDTH - r.w, r.x)),
    y: Math.max(0, Math.min(BOARD_HEIGHT - r.h, r.y)),
  };
}

/* -------------------------------- restoring ------------------------------ */

/**
 * Puts returned blocks back where they were. Entries arrive in board order, so
 * an `after` that names another returning block has already been placed.
 */
export function restoreBlocks(blocks: Block[], returning: Array<{ block: Block; after: string | null }>): Block[] {
  const followers = new Map<string | null, Block>();
  for (const { block, after } of returning) followers.set(after, block);

  // Each block has at most one immediate successor, so this is a walk along a
  // chain rather than a search — undoing a big "Clear mine" returns thousands.
  const result: Block[] = [];
  const placeAfter = (id: string | null) => {
    for (let next = followers.get(id); next; next = followers.get(next.id)) result.push(next);
  };
  placeAfter(null);
  for (const block of blocks) {
    result.push(block);
    placeAfter(block.id);
  }
  return result;
}
