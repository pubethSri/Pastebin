import {
  BOARD_HEIGHT,
  BOARD_WIDTH,
  MAX_ZOOM,
  MoveSchema,
  PlacementSchema,
  type Block,
  type Move,
} from "@pastebin/protocol";
import { decode, widthAt, type Point, type View } from "./stroke";

/**
 * What a board is made of, and the arithmetic of looking at it: steps parsed
 * from blocks, selection boxes, zooming. Putting any of it on a canvas is
 * render.ts's business; what is on screen at any moment is DrawView's.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/* --------------------------------- steps --------------------------------- */

/** A board is a list of these, replayed in order. */
export type Step =
  | { kind: "stroke"; color: string; width: number; eraser: boolean; points: Point[]; box: Rect }
  | { kind: "move"; move: Move }
  | { kind: "image"; mediaId: string; box: Rect };

const rectOf = ([x, y, w, h]: [number, number, number, number]): Rect => ({ x, y, w, h });

export function strokeStep(color: string, width: number, eraser: boolean, points: Point[]): Step {
  // Everything the stroke could touch, so a zoomed-in view can skip the ones
  // it can't see. Wide enough for the hardest press, and for a curve's bulge.
  const margin = widthAt(width, 100) + 8;
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of points) {
    left = Math.min(left, p.x);
    top = Math.min(top, p.y);
    right = Math.max(right, p.x);
    bottom = Math.max(bottom, p.y);
  }
  const box = {
    x: left - margin,
    y: top - margin,
    w: right - left + margin * 2,
    h: bottom - top + margin * 2,
  };
  return { kind: "stroke", color, width, eraser, points, box };
}

/** Null for a block that isn't a board step, or whose geometry is malformed. */
export function parseStep(block: Block): Step | null {
  if (block.kind === "stroke") {
    const stroke = decode(block.text);
    return stroke && strokeStep(block.authorColor, stroke.width, stroke.eraser, stroke.points);
  }
  try {
    if (block.kind === "move") {
      const move = MoveSchema.safeParse(JSON.parse(block.text));
      return move.success ? { kind: "move", move: move.data } : null;
    }
    if (block.kind === "image" && block.media) {
      const place = PlacementSchema.safeParse(JSON.parse(block.text));
      return place.success ? { kind: "image", mediaId: block.media.id, box: rectOf(place.data.r) } : null;
    }
  } catch {
    /* not JSON — one bad block shouldn't take the board down */
  }
  return null;
}

/* ------------------------------- selections ------------------------------ */

/** The box between two corners, whichever way it was dragged. Null if smaller than `least`. */
export function rectBetween(a: Point, b: Point, least: number): Rect | null {
  const rect = {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
  return rect.w < least || rect.h < least ? null : rect;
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

/**
 * Where a pasted picture first appears: in the middle of what you are looking
 * at, at its own size on screen, or shrunk to leave room to grab and drag it.
 */
export function placePicture(width: number, height: number, view: View, unitsPerPixel: number): Rect {
  const visible = { w: BOARD_WIDTH / view.zoom, h: BOARD_HEIGHT / view.zoom };
  const natural = { w: width * unitsPerPixel, h: height * unitsPerPixel };
  const shrink = Math.min(1, (visible.w * 0.6) / natural.w, (visible.h * 0.6) / natural.h);
  const w = Math.max(1, Math.round(natural.w * shrink));
  const h = Math.max(1, Math.round(natural.h * shrink));
  return keepInside({
    x: Math.round(view.x + (visible.w - w) / 2),
    y: Math.round(view.y + (visible.h - h) / 2),
    w,
    h,
  });
}

/** Resizes a picture by its bottom right corner, keeping its shape and staying on the board. */
export function resizeTo(r: Rect, corner: Point, least: number): Rect {
  const shape = r.w / r.h;
  const most = Math.min(BOARD_WIDTH - r.x, (BOARD_HEIGHT - r.y) * shape);
  const floor = Math.min(most, least * Math.max(1, shape));
  // Whichever direction was dragged further leads, so it follows the pointer.
  const w = Math.min(most, Math.max(floor, corner.x - r.x, (corner.y - r.y) * shape));
  return {
    ...r,
    w: Math.max(1, Math.floor(w)),
    h: Math.max(1, Math.min(BOARD_HEIGHT - r.y, Math.round(w / shape))),
  };
}

/* --------------------------------- zooming -------------------------------- */

/** Keeps a view on the board: never closer than MAX_ZOOM, never past an edge. */
export function clampView(v: View): View {
  const zoom = Math.max(1, Math.min(MAX_ZOOM, v.zoom));
  return {
    zoom,
    x: Math.max(0, Math.min(BOARD_WIDTH - BOARD_WIDTH / zoom, v.x)),
    y: Math.max(0, Math.min(BOARD_HEIGHT - BOARD_HEIGHT / zoom, v.y)),
  };
}

/** A spot on screen, as a fraction of the visible board: 0 is left or top, 1 is right or bottom. */
export interface Spot {
  x: number;
  y: number;
}

/**
 * Zooms so that whatever was at `from` ends up at `to`. With the two the same
 * that is zooming at the mouse; with them apart it is a pinch that also drags,
 * and the drawing stays stuck to your fingers.
 */
export function zoomView(view: View, zoom: number, from: Spot, to: Spot = from): View {
  const next = Math.max(1, Math.min(MAX_ZOOM, zoom));
  const x = view.x + (from.x * BOARD_WIDTH) / view.zoom;
  const y = view.y + (from.y * BOARD_HEIGHT) / view.zoom;
  return clampView({ zoom: next, x: x - (to.x * BOARD_WIDTH) / next, y: y - (to.y * BOARD_HEIGHT) / next });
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
