<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import {
    ALLOWED_IMAGE_MIMES,
    BOARD_HEIGHT,
    BOARD_WIDTH,
    BRUSH_WIDTHS,
    ERASER_WIDTHS,
    MAX_ZOOM,
    type Block,
    type Media,
    type Move,
    type Placement,
    type Stroke,
  } from "@pastebin/protocol";
  import {
    clampView,
    contains,
    keepInside,
    parseStep,
    placePicture,
    rectBetween,
    resizeTo,
    strokeStep,
    zoomView,
    type Rect,
    type Spot,
    type Step,
  } from "../board";
  import { aim, append, arm, paintDot, paintPoints, paintSegment, replay, scaleOf, viewBox, wipe } from "../render";
  import {
    appendPoint,
    detailAt,
    encode,
    decode,
    pressureOf,
    toBoard,
    WHOLE_BOARD,
    type Point,
    type View,
  } from "../stroke";
  import { isImageFile } from "../upload";

  let {
    paperId,
    blocks,
    canDraw,
    canUndo,
    canRedo,
    myId,
    /**
     * The room's last socket error, passed for its *identity* rather than its
     * contents. A stroke is painted the moment you draw it, before the server
     * has agreed to it — if the post was refused those pixels are a lie, and
     * the cheapest honest fix is to repaint from what the server actually has.
     */
    errorSignal = null,
    myColor,
    onStroke,
    onMove,
    onUpload,
    onPlaceImage,
    onProblem,
    onUndo,
    onRedo,
    onClearMine,
  }: {
    paperId: string;
    blocks: Block[];
    canDraw: boolean;
    canUndo: boolean;
    canRedo: boolean;
    myId: string | null;
    errorSignal?: unknown;
    /**
     * The drawer's own palette colour — the same one their chip uses, so a
     * board shows at a glance who drew what. Only needed for strokes the server
     * hasn't echoed yet; every other one reads it off its block's `authorColor`.
     */
    myColor: string;
    onStroke: (stroke: Stroke) => void;
    onMove: (paperId: string, move: Move) => void;
    /** Uploads without posting; where the picture goes is decided here. Throws with a reason. */
    onUpload: (file: File) => Promise<Media>;
    onPlaceImage: (paperId: string, mediaId: string, place: Placement) => void;
    onProblem: (message: string) => void;
    onUndo: () => void;
    onRedo: () => void;
    onClearMine: () => void;
  } = $props();

  type Tool = "brush" | "eraser" | "select";
  const SIZE_NAMES = ["Small", "Medium", "Large"];

  let canvas = $state<HTMLCanvasElement | null>(null);
  let holder = $state<HTMLDivElement | null>(null);
  /** The canvas's CSS size, for laying the selection box exactly over it. */
  let frame = $state({ width: 0, height: 0 });
  let tool = $state<Tool>("brush");
  let brushSize = $state(0);
  let eraserSize = $state(0);
  let confirmingClear = $state(false);
  let ctx: CanvasRenderingContext2D | null = null;

  const items = $derived(blocks.filter((b) => b.kind !== "text"));

  /* ------------------------------ painting ------------------------------ */

  /*
   * Two canvases. `base` is off screen and holds exactly what the server has
   * said, replayed in order. The visible one is a copy of it with your own
   * unfinished business on top: strokes still on their way to the server, the
   * line under your pen, a selection being dragged.
   *
   * Keeping them apart is what makes a move safe. A move picks up whatever is
   * on the canvas when it is replayed, so if a half-drawn line were there too,
   * your screen would carry part of it off and nobody else's would.
   */
  let base: CanvasRenderingContext2D | null = null;

  /**
   * What `base` has on it. A new step only ever appends, so the common case is
   * to paint the tail; anything else (an undo, a clear, a fresh snapshot) fails
   * the prefix check in `sync` and replays from scratch. Plain `let`, not
   * `$state`: writing it inside the effect that reads it would be a loop.
   */
  let painted: string[] = [];
  let steps: Step[] = [];

  /** Every step already accounted for. Outlives a repaint, unlike `painted`. */
  let seen = new Set<string>();

  /** Sent but not yet echoed, oldest first. The socket keeps them in order. */
  let pending: Step[] = [];

  /** What part of the board is on screen. Yours alone: it never leaves this tab. */
  let view = $state.raw<View>(WHOLE_BOARD);
  /** The view `base` was last painted for, which lags `view` during a fast gesture. */
  let baseView: View = WHOLE_BOARD;

  /* Pictures arrive after the step that shows them, so a replay paints what it
   * has and this asks for another once the rest lands. A replay, not a patch:
   * a later move may already have copied the gap where the picture belongs. */
  const pictures = new Map<string, HTMLImageElement>();
  const ready = (image: HTMLImageElement) => image.complete && image.naturalWidth > 0;

  function picture(mediaId: string): HTMLImageElement | null {
    const known = pictures.get(mediaId);
    if (known) return ready(known) ? known : null;
    const image = new Image();
    image.onload = () => {
      if (!closed) repaint();
    };
    image.src = `/media/${mediaId}`;
    pictures.set(mediaId, image);
    return null;
  }

  /**
   * Letterboxes the board into whatever space is going, then matches the
   * backing store to it. `Math.min` of the two scales is the letterboxing: the
   * board keeps its shape and the leftover space stays empty, so two people on
   * different screens see the same drawing rather than different crops of one.
   */
  function fit(): void {
    if (!canvas || !ctx || !base || !holder) return;
    const available = holder.getBoundingClientRect();
    if (available.width === 0 || available.height === 0) return;

    const scale = Math.min(available.width / BOARD_WIDTH, available.height / BOARD_HEIGHT);
    const width = Math.max(1, Math.floor(BOARD_WIDTH * scale));
    // From the rounded width, not the free space, so the canvas is the board's
    // exact shape and one scale serves both directions.
    const height = (width * BOARD_HEIGHT) / BOARD_WIDTH;
    frame = { width, height };
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const dpr = window.devicePixelRatio || 1;
    for (const target of [ctx, base]) {
      target.canvas.width = Math.round(width * dpr);
      target.canvas.height = Math.ceil((target.canvas.width * BOARD_HEIGHT) / BOARD_WIDTH);
    }
    repaint();
  }

  /** Brings `base` up to date with the server, then the screen with `base`. */
  function sync(): void {
    if (!base) return;
    const appendable = painted.length <= items.length && painted.every((id, i) => items[i]!.id === id);
    if (!appendable) {
      painted = [];
      steps = [];
    }
    let stale = !appendable || baseView !== view;
    for (let i = painted.length; i < items.length; i++) {
      const item = items[i]!;
      const step = parseStep(item);
      painted.push(item.id);
      if (step) {
        steps.push(step);
        // A move can reach off screen, and then the tail alone won't do.
        stale ||= !append(base, view, step, picture);
      }
      // One of ours we hadn't seen: the echo of the oldest thing still pending.
      if (item.authorId === myId && !seen.has(item.id)) pending.shift();
    }
    seen = new Set(painted);
    if (stale) repaint();
    else compose();
  }

  /** Replays everything the server has said, for the current view. */
  function repaint(): void {
    if (!base) return;
    const started = performance.now();
    replay(base, view, steps, picture);
    replayCost = performance.now() - started;
    baseView = view;
    compose();
  }

  function compose(): void {
    if (!ctx || !base) return;
    const extras = [...pending];
    const floatingStep = selectionStep();
    if (floatingStep) extras.push(floatingStep);

    wipe(ctx);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    if (baseView === view) {
      ctx.drawImage(base.canvas, 0, 0);
    } else {
      // Mid-gesture on a busy board: stretch what we have until it settles.
      const scale = scaleOf(ctx.canvas, view);
      const stretch = view.zoom / baseView.zoom;
      const { width, height } = base.canvas;
      ctx.drawImage(
        base.canvas,
        (baseView.x - view.x) * scale,
        (baseView.y - view.y) * scale,
        width * stretch,
        height * stretch,
      );
    }
    ctx.restore();

    for (const step of extras) {
      if (append(ctx, view, step, picture)) continue;
      // Moving something whose source is off screen. Rare, and worth a full
      // replay — except mid-gesture, when the next frame is about to do one.
      if (baseView === view) replay(ctx, view, [...steps, ...extras], picture);
      break;
    }
    // Both of the above leave the canvas aimed at the view, which is what lets
    // a stroke be drawn straight onto it between one compose and the next.
    aim(ctx, viewBox(ctx.canvas, view), scaleOf(ctx.canvas, view));
    if (live && live.points.length > 0) {
      arm(ctx, myColor, live.eraser);
      paintPoints(ctx, live.width, live.points);
    }
  }

  /* ------------------------------- zooming ------------------------------ */

  /** How long the last replay took, in ms, and how many steps make it assumed slow. */
  let replayCost = 0;
  const MANY_STEPS = 1500;
  let frameRequest = 0;
  let settle: ReturnType<typeof setTimeout> | undefined;

  function look(next: View): void {
    if (active || (next.zoom === view.zoom && next.x === view.x && next.y === view.y)) return;
    view = next;
    // Nowhere to move to any more, so the hand would only stop you drawing.
    if (next.zoom <= 1) hand = false;
    // One repaint per frame, however many events arrive in it.
    if (frameRequest) return;
    frameRequest = requestAnimationFrame(() => {
      frameRequest = 0;
      clearTimeout(settle);
      if (replayCost < 12 && steps.length < MANY_STEPS) return repaint();
      compose();
      settle = setTimeout(repaint, 120);
    });
  }

  /** Steps in and out from the buttons, around the selection if there is one. */
  function zoomBy(factor: number): void {
    const spot: Spot = { x: 0.5, y: 0.5 };
    if (selection) {
      spot.x = ((selection.now.x + selection.now.w / 2 - view.x) * view.zoom) / BOARD_WIDTH;
      spot.y = ((selection.now.y + selection.now.h / 2 - view.y) * view.zoom) / BOARD_HEIGHT;
    }
    look(zoomView(view, view.zoom * factor, spot, { x: 0.5, y: 0.5 }));
  }

  function spotAt(clientX: number, clientY: number): Spot {
    const rect = canvas!.getBoundingClientRect();
    return { x: (clientX - rect.left) / rect.width, y: (clientY - rect.top) / rect.height };
  }

  /** Space held over the board turns the pointer into a hand, as drawing apps do. */
  let spaceHeld = $state(false);
  /**
   * The Hand button: the same thing for a screen with no Space bar, where one
   * finger otherwise has to mean drawing. On top of the picked tool rather than
   * one of them, so switching it off leaves you with what you had.
   */
  let hand = $state(false);
  /** The drag that is moving the view, from where it began. */
  let pan = $state.raw<{ id: number; type: string; x: number; y: number; view: View; going: boolean } | null>(null);

  function startPan(e: PointerEvent): void {
    try {
      canvas?.setPointerCapture(e.pointerId);
    } catch {
      /* as for a stroke: it still works, it just stops at the edge */
    }
    pan = { id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, view, going: e.pointerType !== "touch" };
  }

  function movePan(e: PointerEvent): void {
    if (!pan || e.pointerId !== pan.id) return;
    if (!pan.going) {
      // A hand settling before the pen lands shifts a little. Wait for a drag
      // that is clearly one, then start from here so the board doesn't jump.
      if (Math.hypot(e.clientX - pan.x, e.clientY - pan.y) < 8) return;
      pan = { ...pan, x: e.clientX, y: e.clientY, going: true };
      return;
    }
    look(
      clampView({
        ...pan.view,
        x: pan.view.x - (e.clientX - pan.x) * unitsPerPixel,
        y: pan.view.y - (e.clientY - pan.y) * unitsPerPixel,
      }),
    );
  }

  /**
   * Space also presses whichever button was clicked last, and after picking a
   * tool that is always one. So it is only a hand while the pointer is over the
   * board; anywhere else it is left to do what the keyboard expects of it.
   */
  function onSpace(e: KeyboardEvent): void {
    if (!spaceHeld && !canvas?.matches(":hover")) return;
    e.preventDefault();
    spaceHeld = true;
  }

  function onKeyup(e: KeyboardEvent): void {
    if (e.key !== " " || !spaceHeld) return;
    e.preventDefault(); // Firefox presses the button on the way up
    spaceHeld = false;
  }

  function onWheel(e: WheelEvent): void {
    if (!canvas || pan) return;
    // A trackpad pinch arrives as Ctrl+wheel too. Either way the browser would
    // zoom the whole page, which is never what was meant over the board.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const lines = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      const notch = Math.max(-50, Math.min(50, e.deltaY * lines));
      look(zoomView(view, view.zoom * Math.exp(-notch * 0.008), spotAt(e.clientX, e.clientY)));
    } else if (view.zoom > 1) {
      e.preventDefault();
      const units = BOARD_WIDTH / view.zoom / canvas.getBoundingClientRect().width;
      look(clampView({ ...view, x: view.x + e.deltaX * units, y: view.y + e.deltaY * units }));
    }
  }

  /** Fingers on the glass, and the two that are pinching if any are. */
  const fingers = new Map<number, { x: number; y: number }>();
  let pinch: { a: number; b: number; view: View; from: Spot; apart: number } | null = null;

  function startPinch(): void {
    pan = null;
    const [[a, p], [b, q]] = [...fingers] as [[number, { x: number; y: number }], [number, { x: number; y: number }]];
    pinch = {
      a,
      b,
      view,
      from: spotAt((p.x + q.x) / 2, (p.y + q.y) / 2),
      apart: Math.max(1, Math.hypot(p.x - q.x, p.y - q.y)),
    };
  }

  function movePinch(): void {
    const p = pinch && fingers.get(pinch.a);
    const q = pinch && fingers.get(pinch.b);
    if (!pinch || !p || !q) return;
    const zoom = (pinch.view.zoom * Math.hypot(p.x - q.x, p.y - q.y)) / pinch.apart;
    look(zoomView(pinch.view, zoom, pinch.from, spotAt((p.x + q.x) / 2, (p.y + q.y) / 2)));
  }

  /**
   * Whether a finger belongs to a gesture rather than to drawing.
   *
   * The first finger may already have started a line by the time the second one
   * lands, so a line that has only just begun is taken back. One that has been
   * going for a while was meant, and a stray second finger doesn't cost you it.
   */
  function fingerDown(e: PointerEvent): boolean {
    // A hand steadying a pen is not a pinch, however many places it touches.
    if (active?.type === "pen" || e.timeStamp - penAt < 500) return true;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 1) return false;
    if (fingers.size === 2 && !pinch) {
      if (active && e.timeStamp - active.since > 300) return true;
      if (active) abandon();
      startPinch();
    }
    return true;
  }

  function fingerUp(e: PointerEvent): void {
    fingers.delete(e.pointerId);
    if (pinch && (e.pointerId === pinch.a || e.pointerId === pinch.b)) pinch = null;
  }

  /* ------------------------------ pointers ------------------------------ */

  /** The one pointer being followed. Everything else on the glass is ignored. */
  let active: { id: number; type: string; since: number } | null = null;
  let live: { points: Point[]; width: number; eraser: boolean } | null = null;

  /*
   * Once a pen has touched this board, fingers stop drawing: a hand resting on
   * the glass is a touch like any other, and there is no telling it from a
   * deliberate one. Turned on once, by the first pen, and left to the button
   * after that, so switching it off sticks.
   */
  let penSeen = $state(false);
  let penOnly = $state(false);
  /** When a pen was last near the glass, which is when a resting hand is likely. */
  let penAt = -Infinity;

  function notice(e: PointerEvent): void {
    if (e.pointerType !== "pen") return;
    penAt = e.timeStamp;
    if (penSeen) return;
    penSeen = true;
    penOnly = true;
  }

  function at(e: PointerEvent, rect: DOMRect): Point {
    const p: Point = toBoard(e.clientX, e.clientY, rect, view);
    const z = pressureOf(e);
    if (z !== undefined) p.z = z;
    return p;
  }

  function onPointerDown(e: PointerEvent): void {
    if (!canvas || !ctx) return;
    notice(e);
    if (e.pointerType === "touch") {
      if (fingerDown(e)) return;
      // With a pen to draw with, a finger is free to move the board.
      if (penOnly || hand) return view.zoom > 1 ? startPan(e) : undefined;
    } else if (e.pointerType === "pen") {
      // The pen wins over whatever a hand was doing on the glass.
      pinch = null;
      fingers.clear();
      if (pan?.type === "touch") pan = null;
    }
    if (pan) return;
    const middle = e.pointerType === "mouse" && e.button === 1;
    if (!active && (middle || hand || (spaceHeld && e.pointerType !== "touch"))) return startPan(e);
    if (!canDraw) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (active) {
      // A palm often lands just before the pen does. The pen wins.
      if (e.pointerType !== "pen" || active.type !== "touch") return;
      abandon();
    }

    // Capture keeps the stroke coming even when the finger leaves the canvas,
    // which is what `toBoard`'s clamping is there to absorb. It throws if the
    // pointer is already gone by the time this runs — a released pointer is not
    // a reason to refuse to draw the rest of the stroke.
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* not capturable; the stroke still works, it just won't track off-canvas */
    }
    active = { id: e.pointerId, type: e.pointerType, since: e.timeStamp };
    // A zoom may still be waiting for its frame. Whatever is drawn from here on
    // goes straight on the canvas, so it has to be showing the right place.
    if (baseView !== view) repaint();
    confirmingClear = false;

    const p = at(e, canvas.getBoundingClientRect());
    // Bit 32 is the eraser on the far end of a stylus, whatever tool is picked.
    const flipped = e.pointerType === "pen" && (e.buttons & 32) !== 0;
    if (tool === "select" && !flipped) return grab(p);

    commitSelection();
    const eraser = flipped || tool === "eraser";
    live = {
      points: [p],
      width: Math.max(1, Math.round((eraser ? ERASER_WIDTHS[eraserSize]! : BRUSH_WIDTHS[brushSize]!) / view.zoom)),
      eraser,
    };
    // Paint the dot immediately, so a tap shows up before it is posted.
    arm(ctx, myColor, eraser);
    paintDot(ctx, live.width, p);
  }

  function onPointerMove(e: PointerEvent): void {
    notice(e);
    if (!canvas || !ctx) return;
    if (fingers.has(e.pointerId)) fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pan) return movePan(e);
    if (pinch) return movePinch();
    const rect = canvas.getBoundingClientRect();
    if (!active) {
      const p = at(e, rect);
      hover = onHandle(p) ? "resize" : selection && contains(selection.now, p) ? "move" : null;
      return;
    }
    if (e.pointerId !== active.id) return;
    if (!live) return drag(at(e, rect));

    // A pen reports faster than the screen refreshes and the browser bundles the
    // extra samples into one event. Unbundled, a quick curve stays a curve.
    // Browsers only offer this over HTTPS; without it the event itself will do.
    const bundled = e.getCoalescedEvents?.() ?? [];
    arm(ctx, myColor, live.eraser);
    for (const sample of bundled.length > 0 ? bundled : [e]) {
      const previous = live.points[live.points.length - 1]!;
      const p = at(sample, rect);
      if (!appendPoint(live.points, p, detailAt(view.zoom))) continue;
      paintSegment(ctx, live.width, previous, p);
    }
  }

  function onPointerUp(e: PointerEvent): void {
    fingerUp(e);
    if (pan?.id === e.pointerId) pan = null;
    if (!active || e.pointerId !== active.id) return;
    const finished = live;
    release();
    if (!finished) return drop();

    // Painted again from `pending`, in the simplified form everyone else will
    // get, so nothing shifts when the server's copy replaces it.
    const stroke = encode(finished.points, finished.width, finished.eraser, detailAt(view.zoom));
    pending.push(strokeStep(myColor, stroke.w, finished.eraser, decode(JSON.stringify(stroke))!.points));
    compose();
    onStroke(stroke);
  }

  function onPointerCancel(e: PointerEvent): void {
    fingerUp(e);
    if (pan?.id === e.pointerId) pan = null;
    if (!active || e.pointerId !== active.id) return;
    // The system cancels a touch when it decides it was a palm. A cancelled pen
    // or mouse was still somebody drawing, so that work is kept.
    if (active.type === "touch") abandon();
    else onPointerUp(e);
  }

  function release(): void {
    try {
      if (active) canvas?.releasePointerCapture(active.id);
    } catch {
      /* already released — pointercancel and pointerup can both land here */
    }
    active = null;
    live = null;
  }

  /** Forgets whatever the current pointer was doing, as if it never landed. */
  function abandon(): void {
    release();
    if (corner?.drawn) selection = null;
    corner = null;
    dragFrom = null;
    resizing = false;
    compose();
  }

  /* ------------------------------ selection ----------------------------- */

  /*
   * A selection floats, like Paint's: drag it as often as you like, and it is
   * only put down — posted, and seen by everyone — when you click away, press
   * Enter or pick another tool. Posting on every drop instead would make the
   * second drag pick up whatever the first one had landed on.
   */
  let selection = $state<{
    now: Rect;
    /** What is in the box: a piece of the board, or a picture not yet on it. */
    of: { from: Rect; copy: boolean } | { mediaId: string };
  } | null>(null);
  let hover = $state<"move" | "resize" | null>(null);
  /** Where a new box was started, and whether it has become one yet. */
  let corner: { at: Point; drawn: boolean } | null = null;
  /** Where the selection was grabbed, and where it was at the time. */
  let dragFrom: { pointer: Point; box: Rect } | null = null;
  let resizing = false;

  const asTuple = (r: Rect): [number, number, number, number] => [r.x, r.y, r.w, r.h];

  /** The floating selection as a step, or null while there is nothing to put down. */
  function selectionStep(): Step | null {
    if (!selection) return null;
    const { now, of } = selection;
    if ("mediaId" in of) return { kind: "image", mediaId: of.mediaId, box: now };
    if (of.from.x === now.x && of.from.y === now.y) return null;
    return { kind: "move", move: { r: asTuple(of.from), to: [now.x, now.y], cut: of.copy ? 0 : 1 } };
  }

  const floating = $derived(
    selection !== null &&
      ("mediaId" in selection.of ||
        selection.of.from.x !== selection.now.x ||
        selection.of.from.y !== selection.now.y),
  );
  const isPicture = $derived(selection !== null && "mediaId" in selection.of);

  /** Board units per CSS pixel: how far on the board a fingertip reaches. */
  const unitsPerPixel = $derived(BOARD_WIDTH / view.zoom / Math.max(1, frame.width));

  /** Whether a point is on a picture's resize corner. Generous, because thumbs are. */
  function onHandle(p: Point): boolean {
    if (!selection || !isPicture) return false;
    const { x, y, w, h } = selection.now;
    return Math.max(Math.abs(p.x - x - w), Math.abs(p.y - y - h)) <= 22 * unitsPerPixel;
  }

  function grab(p: Point): void {
    if (onHandle(p)) resizing = true;
    else if (selection && contains(selection.now, p)) dragFrom = { pointer: p, box: selection.now };
    // The old selection isn't put down yet: this may be the first finger of a
    // pinch, and zooming shouldn't cost you what you were holding.
    else corner = { at: p, drawn: false };
  }

  function drag(p: Point): void {
    if (resizing && selection) {
      selection.now = resizeTo(selection.now, p, 40 * unitsPerPixel);
      compose();
    } else if (dragFrom && selection) {
      const { pointer, box } = dragFrom;
      selection.now = keepInside({ ...box, x: box.x + p.x - pointer.x, y: box.y + p.y - pointer.y });
      compose();
    } else if (corner) {
      const box = rectBetween(corner.at, p, 6 * unitsPerPixel);
      if (box && !corner.drawn) {
        commitSelection();
        corner.drawn = true;
      }
      if (corner.drawn) selection = box && { now: box, of: { from: box, copy: false } };
    }
  }

  function drop(): void {
    // A click outside, with no box drawn: that is how you put something down.
    if (corner && !corner.drawn) commitSelection();
    corner = null;
    dragFrom = null;
    resizing = false;
  }

  function post(step: Step): void {
    pending.push(step);
    if (step.kind === "move") onMove(boardId, step.move);
    else if (step.kind === "image") onPlaceImage(boardId, step.mediaId, { r: asTuple(step.box) });
  }

  /** Puts the selection down where it is, and lets go of it. */
  function commitSelection(): void {
    const step = selectionStep();
    selection = null;
    if (step) post(step);
    compose();
  }

  /** Lets go of the selection and puts its contents back where they came from. */
  function cancelSelection(): void {
    selection = null;
    compose();
  }

  function deleteSelection(): void {
    if (!selection || !canDraw) return;
    const { of } = selection;
    selection = null;
    // A duplicate or a picture that was never put down isn't on the board to be deleted.
    if ("from" in of && !of.copy) post({ kind: "move", move: { r: asTuple(of.from), to: null, cut: 1 } });
    compose();
  }

  function duplicateSelection(): void {
    if (!selection || !canDraw) return;
    const from = selection.now;
    commitSelection();
    // Offset so there is something to see; the other way when against an edge.
    const nudge = Math.round(30 * unitsPerPixel);
    const right = from.x + from.w + nudge <= BOARD_WIDTH ? nudge : -nudge;
    const down = from.y + from.h + nudge <= BOARD_HEIGHT ? nudge : -nudge;
    selection = { now: keepInside({ ...from, x: from.x + right, y: from.y + down }), of: { from, copy: true } };
    compose();
  }

  // Read now: by the time the board closes the paper behind this prop is gone.
  const boardId = untrack(() => paperId);
  let closed = false;
  onDestroy(() => {
    closed = true;
    cancelAnimationFrame(frameRequest);
    clearTimeout(settle);
    const step = selectionStep();
    if (step) post(step);
  });

  /* ------------------------------- pictures ----------------------------- */

  let adding = $state(false);

  /**
   * Uploads a picture and floats it like a selection, to be dragged and sized
   * before anyone else sees it. Loaded before it floats, so it never appears as
   * an empty box you have to guess the contents of.
   */
  async function addPicture(file: File): Promise<void> {
    if (adding || !canDraw) return;
    adding = true;
    try {
      const media = await onUpload(file);
      const image = new Image();
      image.src = `/media/${media.id}`;
      await image.decode();
      if (closed) return;
      pictures.set(media.id, image);
      // Pixels on screen, not on the device: a retina screenshot would
      // otherwise arrive twice the size it looked when it was taken.
      const density = unitsPerPixel / (window.devicePixelRatio || 1);
      const now = placePicture(image.naturalWidth, image.naturalHeight, view, density);
      commitSelection();
      tool = "select";
      selection = { now, of: { mediaId: media.id } };
      compose();
    } catch (e) {
      if (!closed) onProblem(e instanceof Error && e.message ? e.message : "that picture couldn't be added");
    } finally {
      adding = false;
    }
  }

  const inTextField = (target: EventTarget | null) =>
    target instanceof HTMLElement && target.closest("input, textarea, [contenteditable]") !== null;

  function onPaste(e: ClipboardEvent): void {
    if (inTextField(e.target)) return;
    const file = Array.from(e.clipboardData?.files ?? []).find(isImageFile);
    if (!file) return;
    e.preventDefault();
    void addPicture(file);
  }

  // For a tablet, which has no Ctrl+V. Browsers only offer it over HTTPS.
  const canReadClipboard = typeof navigator.clipboard?.read === "function";

  async function pasteFromButton(): Promise<void> {
    let file: File | null = null;
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => (ALLOWED_IMAGE_MIMES as readonly string[]).includes(t));
        if (!type) continue;
        file = new File([await item.getType(type)], `pasted.${type.slice("image/".length)}`, { type });
        break;
      }
    } catch {
      return onProblem("the browser didn't allow reading the clipboard");
    }
    if (file) await addPicture(file);
    else onProblem("there's no picture on the clipboard");
  }

  /* ------------------------------- actions ------------------------------ */

  function pick(next: Tool): void {
    if (active) return;
    const wasHand = hand;
    hand = false;
    // Coming back from the hand to the same tool, with a selection still held.
    if (wasHand && next === tool) return;
    commitSelection();
    tool = next;
  }

  /** A move that hasn't been put down yet is the last thing you did, so it goes first. */
  function undo(): void {
    if (active || !canDraw) return;
    const wasFloating = floating;
    cancelSelection();
    if (!wasFloating && canUndo) onUndo();
  }

  function redo(): void {
    if (active || !canDraw || floating || !canRedo) return;
    cancelSelection();
    onRedo();
  }

  function onKeydown(e: KeyboardEvent): void {
    // Ctrl+Z in a text field belongs to the text field.
    if (inTextField(e.target)) return;

    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (key === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (key === "y") {
        e.preventDefault();
        redo();
      }
      return;
    }
    if (key === " ") return onSpace(e);
    if (!selection || active) return;
    if (key === "escape") cancelSelection();
    else if (key === "delete" || key === "backspace") deleteSelection();
    // Enter on a focused button is that button being pressed.
    else if (key === "enter" && canDraw && !(e.target instanceof HTMLButtonElement)) commitSelection();
    else return;
    e.preventDefault();
  }

  /* ------------------------------- effects ------------------------------ */

  $effect(() => {
    if (!canvas || !holder) return;
    ctx = canvas.getContext("2d");
    base = document.createElement("canvas").getContext("2d");
    // The holder, never the canvas: observing an element whose size this
    // callback changes is the loop described in the markup below.
    const observer = new ResizeObserver(() => fit());
    observer.observe(holder);
    untrack(fit);
    return () => observer.disconnect();
  });

  $effect(() => {
    items;
    untrack(sync);
  });

  // Refused, or cut off before an answer came: nothing pending can be trusted,
  // so go back to what the server is known to have.
  $effect(() => {
    const refused = errorSignal;
    const offline = !canDraw;
    if (!refused && !offline) return;
    untrack(() => {
      pending = [];
      compose();
    });
  });

  const touchscreen = window.matchMedia("(pointer: coarse)").matches;
  const moveHint = $derived(
    hand || penOnly
      ? `Drag ${touchscreen ? "with a finger " : ""}to move around`
      : touchscreen
        ? "Drag with two fingers to move around"
        : "Hold Space and drag to move around",
  );

  const percent = (value: number, whole: number) => `${(value / whole) * 100}%`;

  const buttonBase = "shrink-0 rounded-[var(--radius-button)] border text-[12px] disabled:opacity-50";
  const plain = "border-line-strong hover:bg-paper";
  const chosen = "border-ink bg-ink text-white";
</script>

<!-- A key released while another window has focus is never reported here. -->
<svelte:window onkeydown={onKeydown} onkeyup={onKeyup} onblur={() => (spaceHeld = false)} onpaste={onPaste} />

<div class="flex min-h-0 flex-1 flex-col">
  <!--
    The board keeps its aspect ratio and is letterboxed inside whatever space is
    going, so a phone and a desktop are looking at the same drawing rather than
    at different crops of one.
  -->
  <div class="flex min-h-0 flex-1 overflow-hidden p-3">
    <!--
      The canvas is absolutely positioned inside this box and sized by `fit()`
      in JavaScript, which is not a preference — two separate things go wrong
      the obvious way.

      A canvas's *intrinsic* size is its width/height attributes, so a canvas
      laid out by its own content box makes `fit()` writing canvas.width change
      the layout, which fires the ResizeObserver, which calls `fit()` again;
      the browser throttles that loop and strands the backing store at the wrong
      size. And CSS `aspect-ratio` does not shrink a definite width when
      `max-height` clamps, so the letterboxing simply doesn't happen — you get a
      board with the bottom cut off.

      Absolute positioning takes the canvas out of flow, so this box's size
      never depends on it, and the observer below can watch this box safely.
    -->
    <div bind:this={holder} class="relative min-h-0 flex-1">
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <canvas
        bind:this={canvas}
        onpointerdown={onPointerDown}
        onpointermove={onPointerMove}
        onpointerup={onPointerUp}
        onpointercancel={onPointerCancel}
        onwheel={onWheel}
        style="touch-action: none;"
        class="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-[var(--radius-card)] border border-line bg-card select-none
          {canDraw ? '' : 'opacity-60'}
          {pan
          ? 'cursor-grabbing'
          : spaceHeld || hand
          ? 'cursor-grab'
          : !canDraw
          ? 'cursor-not-allowed'
          : tool === 'eraser'
            ? 'cursor-cell'
            : tool === 'select' && hover === 'resize'
              ? 'cursor-nwse-resize'
              : tool === 'select' && hover === 'move'
                ? 'cursor-move'
                : 'cursor-crosshair'}"
      ></canvas>
      {#if selection}
        <!-- Same size and border as the canvas, so a percentage here lands on
             the same spot as the board coordinate it came from. -->
        <div
          class="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 overflow-hidden border border-transparent"
          style:width="{frame.width}px"
          style:height="{frame.height}px"
        >
          <div
            class="absolute border border-dashed border-ink outline outline-1 outline-white/80"
            style:left={percent(selection.now.x - view.x, BOARD_WIDTH / view.zoom)}
            style:top={percent(selection.now.y - view.y, BOARD_HEIGHT / view.zoom)}
            style:width={percent(selection.now.w, BOARD_WIDTH / view.zoom)}
            style:height={percent(selection.now.h, BOARD_HEIGHT / view.zoom)}
          >
            {#if isPicture}
              <div class="absolute -right-1.5 -bottom-1.5 h-3 w-3 rounded-sm border border-white bg-ink"></div>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  </div>

  <div class="safe-bottom border-t border-line bg-card px-3 pt-2">
    <div class="mx-auto flex max-w-5xl flex-wrap items-center gap-2 pb-2">
      {#each [["brush", "Brush"], ["eraser", "Eraser"], ["select", "Select"]] as const as [name, label]}
        <button
          type="button"
          onclick={() => pick(name)}
          disabled={!canDraw}
          aria-pressed={tool === name && !hand}
          class="{buttonBase} px-3 py-1 {tool === name && !hand ? chosen : plain}"
        >
          {label}
        </button>
      {/each}

      {#if tool === "select"}
        <button
          type="button"
          onclick={duplicateSelection}
          disabled={!canDraw || !selection}
          class="{buttonBase} {plain} px-3 py-1"
        >
          Duplicate
        </button>
        <button
          type="button"
          onclick={deleteSelection}
          disabled={!canDraw || !selection}
          title="Remove what's inside the box"
          class="{buttonBase} {plain} px-3 py-1"
        >
          Delete
        </button>
      {:else}
        {#each SIZE_NAMES as name, i}
          {@const picked = (tool === "eraser" ? eraserSize : brushSize) === i}
          <button
            type="button"
            onclick={() => (tool === "eraser" ? (eraserSize = i) : (brushSize = i))}
            disabled={!canDraw}
            aria-pressed={picked}
            aria-label="{name} {tool}"
            title="{name} {tool}"
            class="{buttonBase} grid h-7 w-7 place-items-center {picked ? 'border-ink' : plain}"
          >
            <span class="rounded-full bg-ink" style:width="{4 + i * 4}px" style:height="{4 + i * 4}px"></span>
          </button>
        {/each}
      {/if}

      <button
        type="button"
        onclick={undo}
        disabled={!canDraw || !(canUndo || floating)}
        title="Undo your last action (Ctrl+Z)"
        class="{buttonBase} {plain} px-3 py-1"
      >
        Undo
      </button>
      <button
        type="button"
        onclick={redo}
        disabled={!canDraw || !canRedo || floating}
        title="Redo (Ctrl+Y)"
        class="{buttonBase} {plain} px-3 py-1"
      >
        Redo
      </button>

      {#if canReadClipboard}
        <button
          type="button"
          onclick={pasteFromButton}
          disabled={!canDraw || adding}
          title="Put a copied picture on the board (Ctrl+V)"
          class="{buttonBase} {plain} px-3 py-1"
        >
          Paste image
        </button>
      {/if}

      <div class="flex shrink-0 items-center">
        <button
          type="button"
          onclick={() => zoomBy(1 / 1.5)}
          disabled={view.zoom <= 1}
          aria-label="Zoom out"
          title="Zoom out (Ctrl+scroll, or pinch)"
          class="{buttonBase} {plain} rounded-r-none px-2.5 py-1"
        >
          −
        </button>
        <button
          type="button"
          onclick={() => look(WHOLE_BOARD)}
          disabled={view.zoom <= 1}
          title="Show the whole board"
          class="{buttonBase} {plain} w-13 rounded-none border-x-0 py-1 tabular-nums"
        >
          {Math.round(view.zoom * 100)}%
        </button>
        <button
          type="button"
          onclick={() => zoomBy(1.5)}
          disabled={view.zoom >= MAX_ZOOM}
          aria-label="Zoom in"
          title="Zoom in (Ctrl+scroll, or pinch)"
          class="{buttonBase} {plain} rounded-l-none px-2.5 py-1"
        >
          +
        </button>
      </div>

      <button
        type="button"
        onclick={() => (hand = !hand)}
        disabled={view.zoom <= 1}
        aria-pressed={hand}
        title="Drag to move around while zoomed in"
        class="{buttonBase} px-3 py-1 {hand ? chosen : plain}"
      >
        Hand
      </button>

      {#if penSeen}
        <button
          type="button"
          onclick={() => (penOnly = !penOnly)}
          aria-pressed={penOnly}
          title="Fingers move the board instead of drawing, so a resting hand leaves no marks"
          class="{buttonBase} px-3 py-1 {penOnly ? chosen : plain}"
        >
          Pen only
        </button>
      {/if}

      <span class="min-w-0 flex-1 truncate text-[11px] text-muted">
        {#if !canDraw}
          Reconnecting…
        {:else if adding}
          Adding picture…
        {:else if tool === "select"}
          <span class="hidden sm:inline">
            {selection ? "Click outside to place" : "Moves everyone's work"}
          </span>
        {:else if view.zoom > 1}
          <span class="hidden sm:inline">{moveHint}</span>
        {/if}
      </span>

      <!-- Two-step, like deleting a block: this can remove a lot of work, and
           it is the one button on the board that takes something away. -->
      {#if confirmingClear}
        <button
          type="button"
          onclick={() => {
            cancelSelection();
            onClearMine();
            confirmingClear = false;
          }}
          class="shrink-0 rounded-[var(--radius-button)] border border-rose-500 bg-rose-50 px-3 py-1 text-[12px] font-medium text-rose-700"
        >
          Clear mine?
        </button>
        <button
          type="button"
          onclick={() => (confirmingClear = false)}
          class="shrink-0 rounded-[var(--radius-button)] border border-line-strong px-2 py-1 text-[12px] text-muted"
        >
          No
        </button>
      {:else}
        <button
          type="button"
          onclick={() => (confirmingClear = true)}
          disabled={!canDraw}
          title="Remove everything you drew — nobody else's work is touched"
          class="shrink-0 rounded-[var(--radius-button)] border border-line-strong px-3 py-1 text-[12px] hover:bg-paper disabled:opacity-50"
        >
          Clear mine
        </button>
      {/if}
    </div>
  </div>
</div>
