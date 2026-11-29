// Boots the QEMU-Wasm engine with the webpod guest and attaches its virtio-console to xterm.js.
// Phase-1 demo: the console uses QEMU's stdio chardev through xterm-pty; the webpod ring chardev
// (docs/abi.md, channel mode) replaces it in the next step.
// Query parameters: mem=512M, smp=1 (>1 enables MTTCG), console=serial|virtio.
import "https://unpkg.com/xterm@5.3.0/lib/xterm.js";
import "https://unpkg.com/xterm-pty@0.10.1/index.js";
import initQemu from "./qemu-system-x86_64.js";

const params = new URLSearchParams(location.search);
const memory = params.get("mem") ?? "512M";
const smp = Number(params.get("smp") ?? "1");
// "serial" (ttyS0) or "virtio" (virtconsole hvc0). Guest input through QEMU's stdio chardev does
// not reach virtconsole under emscripten yet; the webpod ring chardev replaces both.
const consoleKind = params.get("console") ?? "serial";

const status = document.getElementById("status");
const t0 = performance.now();
const state = (window.__webpod = { t0, readyMs: null, shellMs: null, error: null });

const xterm = new Terminal({ convertEol: false, scrollback: 5000 });
xterm.open(document.getElementById("terminal"));
window.__term = xterm;
const { master, slave } = openpty();
xterm.loadAddon(master);

let tail = "";
xterm.onWriteParsed(() => {
  if (state.shellMs !== null) return;
  const buf = xterm.buffer.active;
  tail = "";
  for (let i = Math.max(0, buf.length - 40); i < buf.length; i++) {
    tail += buf.getLine(i)?.translateToString(true) + "\n";
  }
  const now = performance.now() - t0;
  if (state.readyMs === null && tail.includes("webpod: init ready")) state.readyMs = now;
  if (state.readyMs !== null && /[#$] $/m.test(tail)) {
    state.shellMs = now;
    status.textContent = `shell after ${(now / 1000).toFixed(1)} s (init ready ${(state.readyMs / 1000).toFixed(1)} s)`;
  }
});

const accel = smp > 1 ? "tcg,tb-size=500,thread=multi" : "tcg,tb-size=500";
const Module = window.Module ?? {};
Module.pty = slave;
Module.onExit = (code) => { state.error = "qemu exited with " + code; status.textContent = state.error; };
Module.onAbort = (what) => { state.error = "qemu aborted: " + what; status.textContent = state.error; };
Module.mainScriptUrlOrBlob = new URL("./qemu-system-x86_64.js", location.href).href;
const consoleArgs = consoleKind === "serial"
  ? ["-serial", "chardev:con0"]
  : ["-serial", "none", "-device", "virtio-serial-pci", "-device", "virtconsole,chardev=con0"];
Module.arguments = [
  "-display", "none", "-vga", "none", "-monitor", "none", "-parallel", "none",
  "-m", memory, "-accel", accel, "-smp", String(smp),
  "-L", "/pack/", "-nic", "none",
  "-chardev", "stdio,id=con0", ...consoleArgs,
  "-kernel", "/pack/bzImage", "-initrd", "/pack/initramfs.cpio.gz",
  "-append", `console=${consoleKind === "serial" ? "ttyS0" : "hvc0"} rdinit=/init loglevel=4 mitigations=off`,
];

status.textContent = "booting…";
try {
  await initQemu(Module);
  state.started = true;
  const tty = Module.TTY;
  const oldPoll = tty.stream_ops.poll;
  tty.stream_ops.poll = function (stream, timeout) {
    if (!slave.readable) return (slave.readable ? 1 : 0) | (slave.writable ? 4 : 0);
    return oldPoll.call(stream, timeout);
  };
} catch (e) {
  state.error = String(e);
  status.textContent = "failed: " + e;
}
