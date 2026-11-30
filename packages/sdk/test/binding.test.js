// Snapshot bindings against the shared vectors (docs/design/snapshot.md §2), like webpod-build's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deviceLayout, ramBytes, snapshotBinding } from "../dist/host/binding.js";

const vectors = JSON.parse(readFileSync(new URL("../../../docs/design/snapshot-binding-vectors.json", import.meta.url), "utf8"));

test("snapshot bindings match the shared vectors", async () => {
  assert.ok(vectors.cases.length >= 3);
  for (const c of vectors.cases) {
    assert.equal(deviceLayout(c.boot.devices), c.layout, c.name);
    assert.deepEqual(await snapshotBinding(c.manifest, c.boot, c.args), c.binding, c.name);
  }
});

test("snapshot bindings refuse what they cannot bind", async () => {
  const boot = { memory: "256M", devices: [] };
  const args = ["-machine", "pc", "-append", "a b"];
  const kernel = { vmlinux: "v", initramfs: "i" };
  await assert.rejects(snapshotBinding({ kernel }, boot, args), (e) => e.code === "UNSUPPORTED" && /build needs commit and wasm/.test(e.message));
  await assert.rejects(snapshotBinding({ build: "b" }, boot, args), (e) => e.code === "UNSUPPORTED" && /kernel needs vmlinux/.test(e.message));
  await assert.rejects(snapshotBinding({ build: "b", kernel }, boot, ["-machine", "pc"]), (e) => /no -append/.test(e.message));
  await assert.rejects(snapshotBinding({ build: "b", kernel }, { memory: "12x" }, args), (e) => e.code === "EINVAL");
  assert.equal((await snapshotBinding({ build: "b", kernel }, boot, args)).cmdline, "a+b");
  // cpu only for engines that pass -cpu (older ones have no such key)
  assert.equal("cpu" in (await snapshotBinding({ build: "b", kernel }, boot, args)), false);
  assert.equal((await snapshotBinding({ build: "b", kernel }, boot, [...args, "-cpu", "qemu64,+popcnt"])).cpu, "qemu64,+popcnt");
  assert.equal(ramBytes("1G"), 2 ** 30);
  assert.equal(ramBytes(256), 2 ** 28);
  assert.equal(ramBytes("12x"), undefined);
});
