<script lang="ts">
  import { drawFish } from "./draw";
  import { FISH_HEIGHT, FISH_WIDTH, MAX_SEED_CHARS } from "./path";

  /** Whose fish it is until a seed is typed. */
  let { name }: { name: string } = $props();

  let typed = $state("");
  /** Blank means your name, so clearing the field brings your own fish back. */
  const seed = $derived(typed.trim() || name.trim());

  let fish = $state.raw<{ seed: string; path: string } | null>(null);
  let failed = $state(false);
  const drawing = $derived(seed !== "" && !failed && fish?.seed !== seed);

  $effect(() => {
    const wanted = seed;
    failed = false;
    if (!wanted) return;
    // A moment's pause, so typing a name doesn't start a fish per letter. It
    // also covers the suggested name, which changes once as the page loads.
    let stop = () => {};
    const timer = setTimeout(() => {
      stop = drawFish(
        wanted,
        (path) => (fish = { seed: wanted, path }),
        () => (failed = true),
      );
    }, 300);
    return () => {
      clearTimeout(timer);
      stop();
    };
  });
</script>

<section class="flex flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-card p-4">
  <!-- Always there at its full size, so the page doesn't jump when the fish arrives. -->
  <svg
    viewBox="0 0 {FISH_WIDTH} {FISH_HEIGHT}"
    role="img"
    aria-label={fish ? `A drawing of the fish called ${fish.seed}` : "A fish, being drawn"}
    class="block h-auto w-full text-ink transition-opacity duration-300 {fish ? (drawing ? 'opacity-30' : '') : 'opacity-0'}"
  >
    <path
      d={fish?.path ?? ""}
      fill="none"
      stroke="currentColor"
      stroke-width="1"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>

  <label class="flex flex-col gap-1 text-[12px] font-medium">
    Fish seed
    <input
      bind:value={typed}
      placeholder={name.trim()}
      maxlength={MAX_SEED_CHARS}
      autocomplete="off"
      class="rounded-[var(--radius-button)] border border-line-strong px-3 py-2 font-ui text-[14px] font-normal outline-none focus:border-ink"
    />
  </label>

  <p class="text-[11px] text-muted" aria-live="polite">
    {#if failed}
      That one got away. Try another seed.
    {:else if drawing}
      Drawing…
    {:else}
      Your name makes your fish; any other words make another. Drawn by
      <a
        href="https://github.com/LingDong-/fishdraw"
        target="_blank"
        rel="noopener noreferrer"
        class="underline underline-offset-2">fishdraw</a
      >.
    {/if}
  </p>
</section>
