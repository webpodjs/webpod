// The package.json and README of @webpodjs/typescript-wasip1 (build.sh):
//   node package.mjs <dir> <version> <tag> <commit> <go> <wasm sha256> <webpod commit>
import { writeFileSync } from "node:fs";
const [dir, version, tag, commit, go, sha, webpod] = process.argv.slice(2);
const script = "https://github.com/mirrorange/webpod/blob/" + webpod + "/scripts/typescript-wasip1/build.sh";
const pj = {
  name: "@webpodjs/typescript-wasip1",
  version,
  description: "TypeScript " + version + "'s tsc built for wasip1/wasm from TypeScript's " + tag + ", unmodified",
  license: "Apache-2.0",
  repository: { type: "git", url: "git+https://github.com/mirrorange/webpod.git", directory: "scripts/typescript-wasip1" },
  files: ["lib", "NOTICE.txt"],
  exports: { "./package.json": "./package.json", "./lib/tsc.wasm": "./lib/tsc.wasm" },
  typescript: { repository: "https://github.com/microsoft/TypeScript", tag, commit, go, build: "cd tsc && GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' ./cmd/tsgo", "lib/tsc.wasm": sha },
  webpod: { commit: webpod, script },
  publishConfig: { access: "public" },
};
writeFileSync(dir + "/package.json", JSON.stringify(pj, null, 2) + "\n");
writeFileSync(dir + "/README.md", [
  "# @webpodjs/typescript-wasip1",
  "",
  "TypeScript " + version + "'s compiler (`tsc`, the Go program of TypeScript 7) built for wasip1/wasm, the lib files",
  "embedded: `lib/tsc.wasm`.",
  "",
  "- Source: TypeScript's tag `" + tag + "` (https://github.com/microsoft/TypeScript, commit " + commit + "), its `tsc/`",
  "  directory, unmodified.",
  "- Build: " + script + ", with " + go + ":",
  "",
  "  ```sh",
  "  cd tsc && GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' ./cmd/tsgo",
  "  ```",
  "",
  "  built twice from empty build caches to the same bytes (sha256 " + sha + ").",
  "- License: Apache-2.0. TypeScript is Copyright (c) Microsoft Corporation (LICENSE, NOTICE.txt: TypeScript's own).",
  "",
  "webpod's host mode runs it in place of `@typescript/typescript-linux-x64`'s executable for the TypeScript 7.0",
  "releases, which have no `@typescript/typescript-wasip1-wasm` of their own (TypeScript publishes one from 7.1 on).",
  "Run it with a WASI preview1 host: `args` as `tsc`'s, the file system preopened at `/`, `PWD` the working directory,",
  "`GOMAXPROCS` unset (Go's wasm has one thread).",
  "",
].join("\n"));
