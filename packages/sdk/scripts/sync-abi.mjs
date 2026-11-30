// Copies the ring implementation from @webpodjs/abi so the SDK's dist/ has no runtime imports.
import { copyFileSync } from "node:fs";
copyFileSync(new URL("../../abi/src/ring.ts", import.meta.url), new URL("../src/host/ring.ts", import.meta.url));
