// sharp 0.32.6's API as gatsby-plugin-sharp and gatsby-plugin-manifest use it, and more: metadata, stats, resizes to
// png / webp / jpeg / avif, blur, tint, trim, withMetadata, composite, raw, toFile, an input it cannot read. What is
// printed does not depend on libvips' version (host mode's is @img/sharp-wasm32's, 8.15): sizes, formats, channels.
const sharp = require("sharp");
const fs = require("fs");
const out = [];
const log = (k, v) => out.push(k + " " + JSON.stringify(v));
(async () => {
  const src = await sharp({ create: { width: 512, height: 384, channels: 4, background: { r: 102, g: 51, b: 153, alpha: 1 } } })
    .composite([{ input: { create: { width: 200, height: 100, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0.5 } } }, left: 40, top: 60 }]).png().toBuffer();
  log("versions", [typeof sharp.versions.vips, sharp.versions.sharp]);
  log("format", ["jpeg", "png", "webp", "heif", "gif", "tiff"].map((f) => [f, sharp.format[f].input.buffer, sharp.format[f].output.buffer]));
  const m = await sharp(src).metadata();
  log("metadata", [m.format, m.width, m.height, m.channels, m.hasAlpha, m.space, m.depth]);
  const st = await sharp(src).stats();
  log("stats", [st.channels.length, st.isOpaque, Math.round(st.channels[0].mean / 10)]);
  for (const size of [48, 192, 512]) {
    const { info } = await sharp(src).resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer({ resolveWithObject: true });
    log("png " + size, [info.width, info.height, info.format, info.channels]);
  }
  for (const [f, o] of [["webp", { quality: 75 }], ["jpeg", { quality: 80, progressive: true }], ["avif", { quality: 50 }]]) {
    const { info } = await sharp(src).flatten({ background: "#ffffff" }).resize(100, 50, { fit: "cover" })[f](o).toBuffer({ resolveWithObject: true });
    log(f, [info.width, info.height, info.format, info.channels]);
  }
  const blur = await sharp(src).resize(20).blur(2).png().toBuffer({ resolveWithObject: true });
  log("blur", [blur.info.width, blur.info.height]);
  const meta = await sharp(src).withMetadata({ density: 144 }).png().toBuffer();
  log("withMetadata", [(await sharp(meta).metadata()).density]);
  const tinted = await sharp(src).resize(10).tint({ r: 255, g: 0, b: 0 }).raw().toBuffer({ resolveWithObject: true });
  log("tint", [tinted.info.width, tinted.info.channels]);
  const trimmed = await sharp(await sharp({ create: { width: 40, height: 30, channels: 3, background: "#ffffff" } }).composite([{ input: { create: { width: 10, height: 8, channels: 3, background: "#000000" } }, left: 12, top: 9 }]).png().toBuffer()).trim().toBuffer({ resolveWithObject: true });
  log("trim", [trimmed.info.width, trimmed.info.height]);
  const notrim = await sharp(src).png().toBuffer({ resolveWithObject: true });
  log("no trim", [notrim.info.width, notrim.info.height]);
  const raw = await sharp(src).resize(4, 4).raw().toBuffer({ resolveWithObject: true });
  log("raw", [raw.info.width, raw.info.channels, raw.data.length]);
  await sharp(src).resize(32).toFile("out.png");
  log("toFile", [(await sharp("out.png").metadata()).width]);
  try { await sharp(Buffer.from("not an image")).metadata(); } catch (e) { log("bad input", e.message); }
  log("concurrency", [typeof sharp.concurrency(), typeof sharp.cache().memory]);
  console.log(out.join("\n"));
})().catch((e) => { console.log(out.join("\n")); console.log("ERROR", e.stack); process.exit(1); });
