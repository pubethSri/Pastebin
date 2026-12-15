<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import {
    BOARD_HEIGHT,
    BOARD_WIDTH,
    BRUSH_WIDTHS,
    ERASER_WIDTHS,
    type Block,
    type Move,
    type Stroke,
  } from "@pastebin/protocol";
  import {
    arm,
    contains,
    keepInside,
    paintDot,
    paintItem,
    paintMove,
    paintPoints,
    paintSegment,
    rectBetween,
    type BoardItem,
    type Rect,
  } from "../board";
  import { appendPoint, encode, pressureOf, toBoard, type Point } from "../stroke";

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

  const items = $derived(blocks.filter((b) => b.kind === "stroke" || b.kind === "move"));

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

  /** Every step already accounted for. Outlives a repaint, unlike `painted`. */
  let seen = new Set<string>();

  /** Sent but not yet echoed, oldest first. The socket keeps them in order. */
  let pending: BoardItem[] = [];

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
    const height = Math.max(1, Math.floor(BOARD_HEIGHT * scale));
    frame = { width, height };
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const dpr = window.devicePixelRatio || 1;
    for (const target of [ctx, base]) {
      // Setting width/height resets the context, so the transform has to be
      // established after it, not before.
      target.canvas.width = Math.round(width * dpr);
      target.canvas.height = Math.round(height * dpr);
      const devicePerBoard = target.canvas.width / BOARD_WIDTH;
      target.setTransform(devicePerBoard, 0, 0, devicePerBoard, 0, 0);
    }
    painted = [];
    sync();
  }

  function wipe(target: CanvasRenderingContext2D): void {
    target.save();
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.globalCompositeOperation = "source-over";
    target.clearRect(0, 0, target.canvas.width, target.canvas.height);
    target.restore();
  }

  /** Brings `base` up to date with the server, then the screen with `base`. */
  function sync(): void {
    if (!base) return;
    const appendable = painted.length <= items.length && painted.every((id, i) => items[i]!.id === id);
    if (!appendable) {
      wipe(base);
      painted = [];
    }
    for (let i = painted.length; i < items.length; i++) {
      const item = items[i]!;
      paintItem(base, item);
      painted.push(item.id);
      // One of ours we hadn't seen: the echo of the oldest thing still pending.
      if (item.authorId === myId && !seen.has(item.id)) pending.shift();
    }
    seen = new Set(painted);
    compose();
  }

  function compose(): void {
    if (!ctx || !base) return;
    wipe(ctx);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(base.canvas, 0, 0);
    ctx.restore();

    for (const item of pending) paintItem(ctx, item);
    const move = selectionMove();
    if (move) paintMove(ctx, move);
    if (live && live.points.length > 0) {
      arm(ctx, myColor, live.eraser);
      paintPoints(ctx, live.width, live.points);
    }
  }

  /* ------------------------------ pointers ------------------------------ */

  /** The one pointer being followed. Everything else on the glass is ignored. */
  let active: { id: number; type: string } | null = null;
  let live: { points: Point[]; width: number; eraser: boolean } | null = null;

  /*
   * Once a pen has touched this board, fingers stop drawing: a hand resting on
   * the glass is a touch like any other, and there is no telling it from a
   * deliberate one. Turned on once, by the first pen, and left to the button
   * after that, so switching it off sticks.
   */
  let penSeen = $state(false);
  let penOnly = $state(false);

  function notice(e: PointerEvent): void {
    if (e.pointerType !== "pen" || penSeen) return;
    penSeen = true;
    penOnly = true;
  }

  function at(e: PointerEvent, rect: DOMRect): Point {
    const p: Point = toBoard(e.clientX, e.clientY, rect);
    const z = pressureOf(e);
    if (z !== undefined) p.z = z;
    return p;
  }

  function onPointerDown(e: PointerEvent): void {
    if (!canDraw || !canvas || !ctx) return;
    notice(e);
    if (e.pointerType === "touch" && penOnly) return;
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
    active = { id: e.pointerId, type: e.pointerType };
    confirmingClear = false;

    const p = at(e, canvas.getBoundingClientRect());
    // Bit 32 is the eraser on the far end of a stylus, whatever tool is picked.
    const flipped = e.pointerType === "pen" && (e.buttons & 32) !== 0;
    if (tool === "select" && !flipped) return grab(p);

    commitSelection();
    const eraser = flipped || tool === "eraser";
    live = {
      points: [p],
      width: eraser ? ERASER_WIDTHS[eraserSize]! : BRUSH_WIDTHS[brushSize]!,
      eraser,
    };
    // Paint the dot immediately, so a tap shows up before it is posted.
    arm(ctx, myColor, eraser);
    paintDot(ctx, live.width, p);
  }

  function onPointerMove(e: PointerEvent): void {
    notice(e);
    if (!canvas || !ctx) return;
    const rect = canvas.getBoundingClientRect();
    if (!active) {
      overSelection = selection !== null && contains(selection.now, at(e, rect));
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
      if (!appendPoint(live.points, p)) continue;
      paintSegment(ctx, live.width, previous, p);
    }
  }

  function onPointerUp(e: PointerEvent): void {
    if (!active || e.pointerId !== active.id) return;
    const finished = live;
    release();
    if (!finished) return drop();

    // Painted again from `pending`, in the simplified form everyone else will
    // get, so nothing shifts when the server's copy replaces it.
    const stroke = encode(finished.points, finished.width, finished.eraser);
    pending.push({ kind: "stroke", text: JSON.stringify(stroke), authorColor: myColor });
    compose();
    onStroke(stroke);
  }

  function onPointerCancel(e: PointerEvent): void {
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
    corner = null;
    dragFrom = null;
    compose();
  }

  /* ------------------------------ selection ----------------------------- */

  /*
   * A selection floats, like Paint's: drag it as often as you like, and it is
   * only put down — posted, and seen by everyone — when you click away, press
   * Enter or pick another tool. Posting on every drop instead would make the
   * second drag pick up whatever the first one had landed on.
   */
  let selection = $state<{ from: Rect; now: Rect; copy: boolean } | null>(null);
  let overSelection = $state(false);
  /** Where a new box was started, while it is being dragged out. */
  let corner: Point | null = null;
  /** Where the selection was grabbed, and where it was at the time. */
  let dragFrom: { pointer: Point; box: Rect } | null = null;

  /** The floating selection as a move, or null while it hasn't gone anywhere. */
  function selectionMove(): Move | null {
    if (!selection) return null;
    const { from, now, copy } = selection;
    if (from.x === now.x && from.y === now.y) return null;
    return { r: [from.x, from.y, from.w, from.h], to: [now.x, now.y], cut: copy ? 0 : 1 };
  }

  const floating = $derived(
    selection !== null && (selection.from.x !== selection.now.x || selection.from.y !== selection.now.y),
  );

  function grab(p: Point): void {
    if (selection && contains(selection.now, p)) {
      dragFrom = { pointer: p, box: selection.now };
      return;
    }
    commitSelection();
    corner = p;
  }

  function drag(p: Point): void {
    if (dragFrom && selection) {
      const { pointer, box } = dragFrom;
      selection.now = keepInside({ ...box, x: box.x + p.x - pointer.x, y: box.y + p.y - pointer.y });
      compose();
    } else if (corner) {
      const box = rectBetween(corner, p);
      selection = box && { from: box, now: box, copy: false };
    }
  }

  function drop(): void {
    corner = null;
    dragFrom = null;
  }

  function post(move: Move): void {
    pending.push({ kind: "move", text: JSON.stringify(move), authorColor: myColor });
    onMove(boardId, move);
  }

  /** Puts the selection down where it is, and lets go of it. */
  function commitSelection(): void {
    const move = selectionMove();
    selection = null;
    if (move) post(move);
    compose();
  }

  /** Lets go of the selection and puts its contents back where they came from. */
  function cancelSelection(): void {
    selection = null;
    compose();
  }

  function deleteSelection(): void {
    if (!selection || !canDraw) return;
    const { from, copy } = selection;
    selection = null;
    // A duplicate that was never put down isn't on the board to be deleted.
    if (!copy) post({ r: [from.x, from.y, from.w, from.h], to: null, cut: 1 });
    compose();
  }

  function duplicateSelection(): void {
    if (!selection || !canDraw) return;
    const from = selection.now;
    commitSelection();
    // Offset so there is something to see; the other way when against an edge.
    const right = from.x + from.w + 30 <= BOARD_WIDTH ? 30 : -30;
    const down = from.y + from.h + 30 <= BOARD_HEIGHT ? 30 : -30;
    selection = { from, now: keepInside({ ...from, x: from.x + right, y: from.y + down }), copy: true };
    compose();
  }

  // Read now: by the time the board closes the paper behind this prop is gone.
  const boardId = untrack(() => paperId);
  onDestroy(() => {
    const move = selectionMove();
    if (move) onMove(boardId, move);
  });

  /* ------------------------------- actions ------------------------------ */

  function pick(next: Tool): void {
    if (active) return;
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
    const target = e.target;
    if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable]")) return;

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
    if (!selection || active) return;
    if (key === "escape") cancelSelection();
    else if (key === "delete" || key === "backspace") deleteSelection();
    // Enter on a focused button is that button being pressed.
    else if (key === "enter" && canDraw && !(target instanceof HTMLButtonElement)) commitSelection();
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

  const percent = (value: number, whole: number) => `${(value / whole) * 100}%`;

  const buttonBase = "shrink-0 rounded-[var(--radius-button)] border text-[12px] disabled:opacity-50";
  const plain = "border-line-strong hover:bg-paper";
  const chosen = "border-ink bg-ink text-white";
</script>

<svelte:window onkeydown={onKeydown} />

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
        style="touch-action: none;"
        class="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-[var(--radius-card)] border border-line bg-card select-none
          {!canDraw
          ? 'cursor-not-allowed opacity-60'
          : tool === 'eraser'
            ? 'cursor-cell'
            : tool === 'select' && overSelection
              ? 'cursor-move'
              : 'cursor-crosshair'}"
      ></canvas>
      {#if selection}
        <!-- Same size and border as the canvas, so a percentage here lands on
             the same spot as the board coordinate it came from. -->
        <div
          class="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 border border-transparent"
          style:width="{frame.width}px"
          style:height="{frame.height}px"
        >
          <div
            class="absolute border border-dashed border-ink outline outline-1 outline-white/80"
            style:left={percent(selection.now.x, BOARD_WIDTH)}
            style:top={percent(selection.now.y, BOARD_HEIGHT)}
            style:width={percent(selection.now.w, BOARD_WIDTH)}
            style:height={percent(selection.now.h, BOARD_HEIGHT)}
          ></div>
        </div>
      {/if}
    </div>
  </div>

  <div class="safe-bottom border-t border-line bg-card px-3 pt-2">
    <div class="mx-auto flex max-w-3xl flex-wrap items-center gap-2 pb-2">
      {#each [["brush", "Brush"], ["eraser", "Eraser"], ["select", "Select"]] as const as [name, label]}
        <button
          type="button"
          onclick={() => pick(name)}
          disabled={!canDraw}
          aria-pressed={tool === name}
          class="{buttonBase} px-3 py-1 {tool === name ? chosen : plain}"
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

      {#if penSeen}
        <button
          type="button"
          onclick={() => (penOnly = !penOnly)}
          aria-pressed={penOnly}
          title="Ignore fingers, so a resting hand doesn't draw"
          class="{buttonBase} px-3 py-1 {penOnly ? chosen : plain}"
        >
          Pen only
        </button>
      {/if}

      <span class="min-w-0 flex-1 truncate text-[11px] text-muted">
        {#if !canDraw}
          Reconnecting…
        {:else if tool === "select"}
          <span class="hidden sm:inline">
            {selection ? "Click outside to place" : "Moves everyone's work"}
          </span>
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
