// src/substitutes.js npmLib (FETCH's registry client, wpm's lib/npm.cjs): install's dependencies, and what skip leaves out.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { FETCH, npmLib } from "../src/substitutes.js";

const require = createRequire(import.meta.url);

// A package's tarball: its files under package/, gzipped (ustar headers).
const tgz = (files) => {
  const parts = [];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), h = Buffer.alloc(512);
    h.write("package/" + name, 0);
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136);
    h.write("        ", 148); h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
};

// A registry of packages { name: { version, dependencies } } on loopback: their packuments, versions and tarballs; the
// paths it was asked for.
const registry = async (pkgs) => {
  const asked = [], tarballs = new Map(), docs = new Map();
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url);
    asked.push(url);
    if (tarballs.has(url)) return res.writeHead(200).end(tarballs.get(url));
    if (docs.has(url)) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(docs.get(url)));
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  for (const [name, p] of Object.entries(pkgs)) {
    const t = tgz({ "package.json": JSON.stringify({ name, version: p.version, dependencies: p.dependencies ?? {} }) });
    const at = "/" + name + "/-/x-" + p.version + ".tgz";
    tarballs.set(at, t);
    const meta = { name, version: p.version, dependencies: p.dependencies ?? {}, dist: { tarball: base + at, integrity: "sha512-" + crypto.createHash("sha512").update(t).digest("base64") } };
    docs.set("/" + name + "/" + p.version, meta);
    docs.set("/" + name, { name, "dist-tags": { latest: p.version }, versions: { [p.version]: meta } });
  }
  return { base, asked, close: () => server.close() };
};

const PKGS = { a: { version: "1.0.0", dependencies: { b: "^1.0.0", "@types/x": "^1.0.0" } }, b: { version: "1.2.0" }, "@types/x": { version: "1.0.3" } };

test("install: a package's dependencies into its node_modules; skip's @types/* left out, not asked for", async () => {
  const reg = await registry(PKGS);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-lib-"));
  try {
    for (const [skip, types] of [["", true], ["@types/*", false]]) {
      const to = path.join(dir, skip ? "skip" : "all");
      reg.asked.length = 0;
      const npm = npmLib(require, reg.base, skip);
      await npm.unpack(await npm.metadata("a", "1.0.0"), to);
      await npm.install(to);
      assert.equal(JSON.parse(fs.readFileSync(path.join(to, "node_modules/b/package.json"), "utf8")).version, "1.2.0");
      assert.equal(fs.existsSync(path.join(to, "node_modules/@types/x/package.json")), types, skip);
      assert.equal(reg.asked.some((u) => u.startsWith("/@types/")), types, skip + ": " + reg.asked.join(" "));
    }
  } finally {
    reg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FETCH (a substitute's fetch): its dependencies, never their type declarations (@types/*)", async () => {
  const reg = await registry(PKGS);
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "npm-fetch-"));
  try {
    const code = await new Promise((resolve) => spawn(process.execPath, ["-e", FETCH, "a", "1.0.0", cache, reg.base], { stdio: "inherit" }).on("exit", resolve));
    assert.equal(code, 0);
    assert.ok(fs.existsSync(path.join(cache, "a@1.0.0/node_modules/b/package.json")));
    assert.ok(!fs.existsSync(path.join(cache, "a@1.0.0/node_modules/@types")));
    assert.ok(!reg.asked.some((u) => u.startsWith("/@types/")), reg.asked.join(" "));
  } finally {
    reg.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
