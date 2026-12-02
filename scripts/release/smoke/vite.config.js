// docs/quickstart.md's config, with the release's engine and node image unpacked next to the app;
// SMOKE_PREVIEW=app (smoke.sh) previews on the app's own origin instead of the SDK's default one.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";

const previewOrigin = process.env.SMOKE_PREVIEW === "app" ? { previewOrigin: false } : {};

export default defineConfig({
  plugins: [react(), webpod({ engine: "./engine", images: { node: "./images/node" }, ...previewOrigin })],
});
