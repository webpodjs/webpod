// The npm packages a release publishes, in dependency order (abi first).
export const PACKAGES = [
  { dir: "abi", name: "@webpodjs/abi" },
  { dir: "sdk", name: "@webpodjs/sdk" },
  { dir: "fs-worker", name: "@webpodjs/fs-worker" },
  { dir: "net-worker", name: "@webpodjs/net-worker" },
  { dir: "react", name: "@webpodjs/react" },
  { dir: "vite-plugin", name: "@webpodjs/vite-plugin" },
];

// Packed with a release (webpodjs-<dir>-<version>.tgz among its assets) but never published: private
// packages a site deploys itself (host-exec: the execution origin's host Workers, deploy/webpodexec-top).
export const PRIVATE_PACKAGES = [{ dir: "host-exec", name: "@webpodjs/host-exec" }];
