import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_EXECUTION_ORIGIN, Pod } from "../dist/index.js";
import { BUILTIN_IMAGES, builtinImageName, clearImageCache, imageToResolve, resolveBuiltinImage, resolvedPodId } from "../dist/images.js";
import { FEATURES } from "../dist/exec/protocol.js";

const PAGE = "https://exec.example/webpod/v1.2.3/sdk/exec-frame.html";
const BASE = "https://exec.example/webpod/v1.2.3/";

/** fetch() answering `files` (URL -> JSON), 404 otherwise; the URLs asked for in `asked`. */
function serve(t, files, fail = {}) {
  clearImageCache();
  const asked = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (fail[String(url)]) return fail[String(url)]();
    const body = files[String(url)];
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(JSON.stringify(body), { status: 200 });
  };
  t.after(() => (globalThis.fetch = before));
  return asked;
}

const nodeFast = (dir = `${BASE}images/node-fast/`) => ({
  [`${dir}build.json`]: { shares: ["webpod-home", "webpod-tmp", "webpod-trees", "webpod-tools"], guestPath: { "/bin": ["sh", "git"], relative: ["x"] }, tools: [{ name: "rg", integrity: "sha512-x" }] },
  [`${dir}boot/boot.json`]: {},
  [`${dir}boot-384m/boot.json`]: {},
});

test("built-in image names: webpod-images' images, with or without webpod/", () => {
  assert.deepEqual(Object.keys(BUILTIN_IMAGES), ["base", "node", "node-fast", "python"]);
  assert.equal(builtinImageName("node-fast"), "node-fast");
  assert.equal(builtinImageName("webpod/node"), "node");
  for (const other of [undefined, "", "docker.io/library/node:24", "webpod/ruby", "constructor", "toString"]) assert.equal(builtinImageName(other), null);
});

test("a built-in image is resolved only where the app gave no FS Worker with an image", () => {
  assert.equal(imageToResolve({ image: "node" }), "node");
  assert.equal(imageToResolve({ image: "node", engine: { manifestUrl: "/m" } }), "node");
  assert.equal(imageToResolve({ image: "node", engine: { fs: { url: "/fs.js", init: { podId: "a" } } } }), "node");
  assert.equal(imageToResolve({ image: "node", engine: { fs: { url: "/fs.js", init: { imageUrl: "/root.erofs" } } } }), null);
  assert.equal(imageToResolve({ image: "node", engine: { fs: async () => ({}) } }), null);
  assert.equal(imageToResolve({ image: "node", guest: false }), null);
  assert.equal(imageToResolve({ image: "node", guest: "on-demand" }), "node");
  assert.equal(imageToResolve({ image: "node", backend: {} }), null);
  assert.equal(imageToResolve({}), null);
  assert.equal(resolvedPodId({ image: "node" }), "webpod");
  assert.equal(resolvedPodId({ image: "node", persist: "p" }), "p");
  assert.equal(resolvedPodId({ image: "node", persist: "p", engine: { fs: { url: "/fs.js", init: { podId: "own" } } } }), "own");
  assert.ok(FEATURES.includes("image:builtin"));
});

test("resolved in the execution origin: its engine, Workers, the image's disk, shares, boot snapshots, guestPath, tools", async (t) => {
  const asked = serve(t, nodeFast());
  const dir = `${BASE}images/node-fast/`;
  const o = await resolveBuiltinImage({ image: "node-fast", hostExec: { node: true }, persist: "proj", waitFor: "workspace" }, PAGE);
  assert.deepEqual(o, {
    image: "node-fast",
    hostExec: { node: true, guestPath: { "/bin": ["sh", "git"] } },
    persist: "proj",
    waitFor: "workspace",
    engine: {
      manifestUrl: `${BASE}engine/engine-manifest.json`,
      fs: {
        url: `${BASE}fs-worker/worker.js`,
        init: { podId: "proj", imageUrl: `${dir}root.erofs`, manifestUrl: `${dir}root.erofs.wpim`, dataSize: 2 ** 31, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp", "webpod-trees", "webpod-tools"] },
      },
      net: { url: `${BASE}net-worker/worker.js` },
      bootSnapshot: [`${dir}boot/`, `${dir}boot-384m/`],
    },
    tools: [{ name: "rg", integrity: "sha512-x" }],
  });
  assert.deepEqual(asked.sort(), [`${dir}boot-384m/boot.json`, `${dir}boot/boot.json`, `${dir}build.json`]);
});

test("the app's fields win; an image without a boot snapshot boots cold with bootPod's memory", async (t) => {
  const dir = `${BASE}images/base/`;
  serve(t, { [`${dir}build.json`]: {} });
  const cold = await resolveBuiltinImage({ image: "webpod/base" }, PAGE);
  assert.equal(cold.memory, "1GiB");
  assert.equal(cold.engine.bootSnapshot, undefined);
  assert.deepEqual(cold.engine.fs.init, { podId: "webpod", imageUrl: `${dir}root.erofs`, manifestUrl: `${dir}root.erofs.wpim`, dataSize: 2 ** 31, workspace: {} });
  assert.equal(cold.tools, undefined);
  assert.equal(cold.hostExec, undefined);

  serve(t, nodeFast());
  const own = await resolveBuiltinImage({
    image: "node-fast",
    memory: "2GiB",
    tools: [],
    hostExec: { node: true, guestPath: { "/x": [] } },
    engine: { manifestUrl: "/m", fs: { url: "/fs.js", init: { dataSize: 1 << 30, shares: [] }, options: { timeoutMs: 1 } }, net: { url: "/net.js" }, bootSnapshot: "/b/" },
  }, PAGE);
  assert.equal(own.memory, "2GiB");
  assert.deepEqual(own.tools, []);
  assert.deepEqual(own.hostExec.guestPath, { "/x": [] });
  assert.equal(own.engine.manifestUrl, "/m");
  assert.equal(own.engine.fs.url, "/fs.js");
  assert.deepEqual(own.engine.fs.options, { timeoutMs: 1 });
  assert.equal(own.engine.fs.init.dataSize, 1 << 30);
  assert.deepEqual(own.engine.fs.init.shares, []);
  assert.equal(own.engine.fs.init.imageUrl, `${BASE}images/node-fast/root.erofs`);
  assert.deepEqual(own.engine.net, { url: "/net.js" });
  assert.equal(own.engine.bootSnapshot, "/b/");

  // Not a built-in image, or one the app gave: as given.
  const given = { image: "node", engine: { fs: { url: "/fs.js", init: { imageUrl: "/r" } } } };
  assert.equal(await resolveBuiltinImage(given, PAGE), given);
});

test("an image the execution origin does not serve: ENOENT, with what to give instead; one not reachable now: EIO", async (t) => {
  const build = `${BASE}images/python/build.json`;
  serve(t, {});
  await assert.rejects(resolveBuiltinImage({ image: "python" }, PAGE), (e) => e.code === "ENOENT" && e.message.includes(`${build}: HTTP 404`) && /give engine\.fs/.test(e.message));
  serve(t, {}, { [build]: () => new Response("gone", { status: 410 }) });
  await assert.rejects(resolveBuiltinImage({ image: "python" }, PAGE), (e) => e.code === "ENOENT" && e.message.includes(`${build}: HTTP 410`));
  serve(t, {}, { [build]: () => new Response("busy", { status: 503 }) });
  await assert.rejects(resolveBuiltinImage({ image: "python" }, PAGE), (e) => e.code === "EIO" && e.message.includes(`${build}: HTTP 503`) && !/does not serve/.test(e.message));
  serve(t, {}, { [build]: () => Promise.reject(new TypeError("Failed to fetch")) });
  await assert.rejects(resolveBuiltinImage({ image: "python" }, PAGE), (e) => e.code === "EIO" && e.message.includes(`${build}: Failed to fetch`));
});

test("ephemeral: the id is bootPod's; a boot snapshot turned off boots with bootPod's memory; files fetched once", async (t) => {
  const asked = serve(t, nodeFast());
  const ephemeral = await resolveBuiltinImage({ image: "node-fast", ephemeral: true }, PAGE);
  assert.equal(ephemeral.engine.fs.init.podId, "webpod");
  assert.equal(ephemeral.ephemeral, true);
  assert.equal(ephemeral.persist, undefined);
  assert.equal(asked.length, 3);
  // Another boot of the image: build.json and boot.json from this page's first fetch.
  const again = await resolveBuiltinImage({ image: "node-fast", persist: "p2" }, PAGE);
  assert.equal(asked.length, 3);
  assert.equal(again.engine.fs.init.podId, "p2");
  assert.equal(again.memory, undefined);
  for (const off of ["", []]) {
    const o = await resolveBuiltinImage({ image: "node-fast", engine: { bootSnapshot: off } }, PAGE);
    assert.deepEqual(o.engine.bootSnapshot, off);
    assert.equal(o.memory, "1GiB");
  }
  assert.equal((await resolveBuiltinImage({ image: "node-fast", engine: { snapshot: "s1" } }, PAGE)).memory, undefined);
  // A file that did not load is fetched again.
  const build = `${BASE}images/base/build.json`;
  let n = 0;
  serve(t, {}, { [build]: () => (++n === 1 ? Promise.reject(new TypeError("offline")) : new Response("{}", { status: 200 })) });
  await assert.rejects(resolveBuiltinImage({ image: "base" }, PAGE), (e) => e.code === "EIO");
  assert.equal((await resolveBuiltinImage({ image: "base" }, PAGE)).engine.fs.init.imageUrl, `${BASE}images/base/root.erofs`);
});

test("Pod.boot of a built-in image without an engine runs in the default execution origin; in this page it says why not", async (t) => {
  globalThis.location = { href: "https://app.example/", origin: "https://app.example" };
  t.after(() => {
    delete globalThis.location;
    Pod.defaultExecutionOrigin = DEFAULT_EXECUTION_ORIGIN;
  });
  // (no document here: the frame cannot be made, so the boot tells where it went)
  await assert.rejects(Pod.boot({ image: "node-fast" }), (e) => e.code === "UNSUPPORTED" && /needs a page/.test(e.message) && e.message.includes(`a pod of the built-in image node-fast without an engine of the app's runs in an execution origin unless executionOrigin says otherwise: Pod.defaultExecutionOrigin, ${DEFAULT_EXECUTION_ORIGIN}`));
  await assert.rejects(Pod.boot({ image: "node-fast", engine: { onLog() {} } }), (e) => e.code === "UNSUPPORTED" && /needs a page/.test(e.message));
  await assert.rejects(Pod.boot({ image: "node-fast", executionOrigin: false }), (e) => e.code === "ENGINE_UNAVAILABLE" && /image node-fast: a built-in image's files are an execution origin's/.test(e.message));
  // The app's own engine in this page: booted here, as before (the image is its label).
  const here = new Error("booted in this page");
  await assert.rejects(Pod.boot({ image: "node-fast", engine: { manifestUrl: "/m", loadManifest: async () => { throw here; } } }), (e) => e === here);
  Pod.defaultExecutionOrigin = false;
  await assert.rejects(Pod.boot({ image: "node-fast" }), (e) => e.code === "ENGINE_UNAVAILABLE" && /built-in image/.test(e.message));
  // Not a built-in image: no engine, as before.
  Pod.defaultExecutionOrigin = DEFAULT_EXECUTION_ORIGIN;
  await assert.rejects(Pod.boot({ image: "docker.io/library/node:24" }), (e) => e.code === "ENGINE_UNAVAILABLE" && /no engine configured/.test(e.message));
});
