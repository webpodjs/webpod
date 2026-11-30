// docs/quickstart.md's config, with the release's engine and node image unpacked next to the app.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webpod from "@webpodjs/vite-plugin";

export default defineConfig({
  plugins: [react(), webpod({ engine: "./engine", images: { node: "./images/node" } })],
});
