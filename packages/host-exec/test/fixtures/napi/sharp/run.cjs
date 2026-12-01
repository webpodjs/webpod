// sharp: a generated image resized and re-encoded; what is stable across libvips builds goes to dist/result.txt.
const fs = require("fs"), crypto = require("crypto");
(async () => {
  const sharp = require("sharp");
  const img = sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 30, b: 90 } } });
  const png = await img.png().toBuffer();
  const meta = await sharp(png).metadata();
  const { data, info } = await sharp(png).resize(16, 12).raw().toBuffer({ resolveWithObject: true });
  const out = [meta.format, meta.width, meta.height, info.width, info.height, info.channels, crypto.createHash("sha1").update(data).digest("hex")];
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/result.txt", out.join("\n") + "\n");
  console.log(out.join(" "));
})().catch((e) => { console.error(e); process.exit(1); });
