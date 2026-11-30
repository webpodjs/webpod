import { defineConfig } from "vite";
import webpod from "@webpodjs/vite-plugin";

const repo = new URL("../../", import.meta.url).pathname;
export default defineConfig({
  plugins: [
    webpod({
      engine: process.env.WEBPOD_ENGINE ?? repo + "engines/qemu-wasm/dist",
      images: { node: (process.env.WEBPOD_IMAGES ?? repo + "dist/images") + "/node" },
      copy: { images: process.env.WEBPOD_COPY_IMAGES === "1" },
      // vite dev only: tokens for a local webpod-relay (raw TCP, ?tcp=github.com:22; README).
      devRelay: { allow: (process.env.WEBPOD_RELAY_ALLOW ?? "github.com:22").split(",") },
    }),
  ],
});
