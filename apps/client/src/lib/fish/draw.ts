/** Far longer than any fish takes, even on an old phone. */
const GIVE_UP_MS = 30_000;

/**
 * Draws a fish in the background.
 *
 * Working one out takes from a tenth of a second to a few seconds, and on the
 * main thread that would be time when the name field ignores you. A worker of
 * its own for each, because the only way to stop one halfway is to end its
 * worker — and typing a new seed makes the last one pointless.
 *
 * Returns the way to stop it; after that, neither callback is called.
 */
export function drawFish(seed: string, onDrawn: (path: string) => void, onFailed: () => void): () => void {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  } catch {
    onFailed();
    return () => {};
  }
  const stop = () => {
    clearTimeout(timer);
    worker.terminate();
  };
  const fail = () => {
    stop();
    onFailed();
  };
  const timer = setTimeout(fail, GIVE_UP_MS);
  worker.onerror = fail;
  worker.onmessage = (e: MessageEvent<string>) => {
    stop();
    onDrawn(e.data);
  };
  worker.postMessage(seed);
  return stop;
}
