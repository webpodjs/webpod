import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";

// WEBPOD_ENGINE: the engine build (engine-manifest.json, ...); WEBPOD_IMAGES: webpod-build output
// with a node image (images/build.sh node).
const repo = new URL("../../", import.meta.url).pathname;
export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    webpod({
      engine: process.env.WEBPOD_ENGINE ?? repo + "engines/qemu-wasm/dist",
      images: { node: (process.env.WEBPOD_IMAGES ?? repo + "dist/images") + "/node" },
      // WEBPOD_PATH: URL path of the webpod assets (default "webpod"), e.g. versioned for long caching.
      path: process.env.WEBPOD_PATH,
      // Images are large: host them next to the app rather than in every build.
      copy: { images: process.env.WEBPOD_COPY_IMAGES === "1" },
      // The preview runs the project's own code: on an origin of its own, apart from the IDE's
      // storage and pods (docs/deploy.md, "Previews and isolation"). vite dev and vite preview: the
      // next port. A build: WEBPOD_PREVIEW_URL, where dist-preview/ is hosted ({id}: an origin per
      // preview), and WEBPOD_PREVIEW_HOSTS, the IDE's origins (comma-separated); without them the
      // SDK's default (Pod.defaultPreviewRelay: its own preview origins from 0.2.0 on, the IDE's
      // origin with an unreleased SDK).
      previewOrigin:
        command === "build" && !process.env.WEBPOD_PREVIEW_URL
          ? undefined
          : { url: process.env.WEBPOD_PREVIEW_URL, hosts: process.env.WEBPOD_PREVIEW_HOSTS?.split(",") },
    }),
  ],
}));
