import { main } from "./fishdraw.js";
import { toPath } from "./path";

// One seed in, one path out. See draw.ts for why this isn't on the main thread.
self.onmessage = (e: MessageEvent<string>) => self.postMessage(toPath(main(e.data)));
