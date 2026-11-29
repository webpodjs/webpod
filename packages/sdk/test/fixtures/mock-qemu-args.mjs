// The mock engine's qemu-args.js: what snapshot bindings read (-machine, -append).
export function buildArgs(m) {
  return { args: ["-machine", "pc,memory-backend=webpod.ram", "-m", String(m.memory), "-append", ["console=hvc0 rdinit=/init", m.kernelCmdline].filter(Boolean).join(" ")] };
}
