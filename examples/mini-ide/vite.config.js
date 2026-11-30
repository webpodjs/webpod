import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";

// WEBPOD_ENGINE: the engine build (engine-manifest.json, ...); WEBPOD_IMAGES: webpod-build output
// with a node image (images/build.sh node).
const repo = new URL("../../", import.meta.url).pathname;
export default defineConfig({
  plugins: [
    react(),
    webpod({
      engine: process.env.WEBPOD_ENGINE ?? repo + "engines/qemu-wasm/dist",
      images: { node: (process.env.WEBPOD_IMAGES ?? repo + "dist/images") + "/node" },
      // WEBPOD_PATH: URL path of the webpod assets (default "webpod"), e.g. versioned for long caching.
      path: process.env.WEBPOD_PATH,
      // Images are large: host them next to the app rather than in every build.
      copy: { images: process.env.WEBPOD_COPY_IMAGES === "1" },
    }),
  ],
});
