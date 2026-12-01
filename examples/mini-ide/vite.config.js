import { existsSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";
import { DEFAULT_EXECUTION_ORIGIN } from "@webpodjs/sdk";

// WEBPOD_ENGINE: the engine build (engine-manifest.json, ...); WEBPOD_IMAGES: webpod-build output
// with the node and node-fast images (images/build.sh node node-fast); WEBPOD_NPM_TREE: npm's tree for
// host processes (a release's webpod-npm-tree-<version>.bin), served by the dev execution origin.
const repo = new URL("../../", import.meta.url).pathname;
const images = process.env.WEBPOD_IMAGES ?? repo + "dist/images";
const tree = process.env.WEBPOD_NPM_TREE ?? repo + "dist/npm-tree.bin";
export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    webpod({
      engine: process.env.WEBPOD_ENGINE ?? repo + "engines/qemu-wasm/dist",
      // node: the guest mode (?mode=guest); node-fast: the fast mode, node and npm as host processes.
      images: { node: images + "/node", "node-fast": images + "/node-fast" },
      // WEBPOD_PATH: URL path of the webpod assets (default "webpod"), e.g. versioned for long caching.
      path: process.env.WEBPOD_PATH,
      // Images are large: host them next to the app rather than in every build.
      copy: { images: process.env.WEBPOD_COPY_IMAGES === "1" },
      // Without a tree the SDK takes tree.bin next to the Worker, if there is one (webpodexec.top has it).
      hostExec: existsSync(tree) ? { tree } : true,
      // The fast mode's pods run in an execution origin, apart from the IDE (docs/host-exec.md,
      // "Security"). vite dev and vite preview: port + 2 of the other loopback name. A build:
      // WEBPOD_EXEC_URL, by default the SDK's own (Pod.defaultExecutionOrigin: webpodexec.top's
      // directory for this SDK version), which serves the engine, Workers, host-exec, npm's tree and the
      // images; the dist-exec/ the build writes then needs no host. WEBPOD_EXEC_HOSTS: the IDE's origins
      // for that dist-exec/ (comma-separated), for a local copy of the execution origin.
      // WEBPOD_EXEC_ORIGIN=0: host processes in the IDE's page instead (local checks only: Playwright's
      // WebKit gives a cross-site frame 100 MB, too little for npm install).
      executionOrigin:
        process.env.WEBPOD_EXEC_ORIGIN === "0"
          ? false
          : command === "build"
          ? { url: process.env.WEBPOD_EXEC_URL ?? new URL("../", DEFAULT_EXECUTION_ORIGIN).href, hosts: process.env.WEBPOD_EXEC_HOSTS?.split(",") ?? ["https://webpod.top"], outDir: process.env.WEBPOD_EXEC_OUT }
          : true,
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
