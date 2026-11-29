import { WebPodError } from "./errors.js";

const UNITS: Record<string, number> = {
  "": 1,
  b: 1,
  k: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gib: 1024 ** 3,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
};

/** Parses `256MiB`, `1GiB`, `512m` or a byte count into bytes. */
export function parseSize(size: string | number): number {
  if (typeof size === "number") {
    if (Number.isInteger(size) && size > 0) return size;
    throw new WebPodError("EINVAL", `invalid size: ${size}`);
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]*)\s*$/.exec(size);
  const unit = m ? UNITS[m[2]!.toLowerCase()] : undefined;
  if (!m || unit === undefined) throw new WebPodError("EINVAL", `invalid size: ${size}`);
  const bytes = Math.round(Number(m[1]) * unit);
  if (bytes <= 0) throw new WebPodError("EINVAL", `invalid size: ${size}`);
  return bytes;
}
