// node --test 'engines/qemu-wasm/test/*.test.mjs': qemu-args.js's command lines.
import assert from "node:assert/strict";
import test from "node:test";
import { buildArgs } from "../host/qemu-args.js";

const boot = { memory: "512M", cpus: 1, kernelCmdline: "quiet", devices: [{ slot: 0, class: "console", id: "console0", capacity: 65536 }] };
const values = (args, flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
const without = (args, flags) => args.filter((a, i) => !flags.includes(a) && !flags.includes(args[i - 1]));

test("an incoming boot without the kernel (resumeOnly): the PVH option ROM instead of -kernel, -initrd and -append", () => {
  const cold = buildArgs(boot).args;
  assert.deepEqual(values(cold, "-kernel"), ["/pack/vmlinux"]);
  assert.deepEqual(values(cold, "-initrd"), ["/pack/initramfs.cpio"]);
  assert.equal(values(cold, "-option-rom").length, 0);
  const resume = buildArgs({ ...boot, incoming: true, resumeOnly: true }).args;
  for (const f of ["-kernel", "-initrd", "-append"]) assert.equal(values(resume, f).length, 0, f);
  // (found in -L, as the PVH path's own: the same RAM block, /rom@genroms/pvh.bin)
  assert.deepEqual(values(resume, "-option-rom"), ["pvh.bin,bootindex=0"]);
  assert.deepEqual(values(resume, "-incoming"), ["defer"]);
  // The rest as an incoming boot's with the kernel.
  const incoming = buildArgs({ ...boot, incoming: true }).args;
  assert.deepEqual(without(resume, ["-option-rom"]), without(incoming, ["-kernel", "-initrd", "-append"]));
  // Not incoming: resumeOnly means nothing.
  assert.deepEqual(buildArgs({ ...boot, resumeOnly: true }).args, cold);
});
