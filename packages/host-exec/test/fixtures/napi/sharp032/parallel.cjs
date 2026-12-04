// sharp 0.32.6 with libvips' threads at concurrency 4 (host mode: seven emscripten pthreads, light threads) and eight
// operations at once, twice; then the process exits at once, its threads still there (none may be left running).
const sharp = require("sharp");
(async () => {
  // (after a pause, as an app's image jobs come after its start: the light Workers host mode starts ahead are ready)
  await new Promise((r) => setTimeout(r, 500));
  sharp.concurrency(4);
  const src = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 30, g: 144, b: 255 } } }).png().toBuffer();
  for (let round = 0; round < 2; round++) {
    const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => sharp(src).resize(100 + 10 * i).blur(1 + (i % 3))[["png", "jpeg", "webp"][i % 3]]().toBuffer({ resolveWithObject: true })));
    console.log("round " + round + ": " + outs.map(({ info }) => info.width + "x" + info.height + " " + info.format).join(", "));
  }
  console.log("concurrency " + sharp.concurrency());
  process.exit(0);
})().catch((e) => { console.log("ERROR", e.stack); process.exit(1); });
