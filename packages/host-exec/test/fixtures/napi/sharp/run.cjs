// sharp: a generated image resized and encoded (png, jpeg, webp, avif), its metadata, a raw resize, eight resizes at
// once; each output's sha1 goes to dist/result.txt.
const fs = require("fs"), crypto = require("crypto");
const sha = (b) => crypto.createHash("sha1").update(b).digest("hex");
(async () => {
  const sharp = require("sharp");
  const t = Date.now();
  const base = sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 30, b: 90 } } }).composite([{ input: { create: { width: 20, height: 10, channels: 4, background: { r: 0, g: 120, b: 255, alpha: 0.5 } } }, left: 5, top: 7 }]);
  const png = await base.clone().png().toBuffer();
  const out = ["png " + png.length + " " + sha(png)];
  const meta = await sharp(png).metadata();
  out.push("metadata " + [meta.format, meta.width, meta.height, meta.channels, meta.hasAlpha].join(" "));
  const { data, info } = await sharp(png).resize(16, 12).raw().toBuffer({ resolveWithObject: true });
  out.push("resize raw " + [info.width, info.height, info.channels].join("x") + " " + sha(data));
  for (const f of ["jpeg", "webp", "avif"]) {
    const b = await sharp(png).resize(32, 24)[f]({ quality: 80 }).toBuffer();
    out.push(f + " " + b.length + " " + sha(b));
  }
  // libvips' threads at concurrency 4 (host mode: seven emscripten pthreads, light threads) and eight operations at once
  sharp.concurrency(4);
  const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => sharp(png).resize(40 + 4 * i)[["png", "jpeg", "webp"][i % 3]]().toBuffer()));
  out.push("parallel " + outs.map((b) => b.length + " " + sha(b).slice(0, 12)).join(", "));
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/result.txt", out.join("\n") + "\n");
  console.log(out.join("\n"), "\n" + (Date.now() - t) + " ms");
})().catch((e) => { console.error(e); process.exit(1); });
