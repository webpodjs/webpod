// sharp 0.32's native addon (build/Release/sharp-<platform>.node: node-gyp on libvips 8.14, no wasm build; and a copy
// of it, gatsby's engines load.cache/query-engine/assets/build/Release/sharp-linux-x64.node) in host mode (
// gatsby 5's gatsby-plugin-sharp): @img/sharp-wasm32's binding (sharp 0.33.5's C++ on libvips 8.15, emscripten),
// with sharp 0.32's options as that one reads them. Its images are libvips 8.15's: not always the same bytes as
// 0.32's native ones.
//   0.33 renamed and reworked a few options: colourspaceInput is colourspacePipeline; withMetadata (keep all
// metadata, an sRGB or the given ICC profile) is keepMetadata's bits and withIccProfile; withMetadataStrs is withExif
// (merged into the input's); tintA / tintB (Lab chroma) is tint (an sRGB colour, of which it takes the chroma: one of
// lightness 50 with that chroma); trimThreshold 0 (no trim) is -1. It reads some 0.32 did not have (minAmpl,
// precision, trimLineArt, tiffMiniswhite, heifBitdepth; unflatten and webpPreset before 0.32.6): their defaults.
// libvipsVersion is the one the package's install put in vendor/ (its package.json's config.libvips; sharp 0.32's JS
// finds its vendor directory by it: sharp.versions, sharp.vendor, which gatsby's engines check), else the wasm build's.
// (Its version and the emnapi runtime's: impl-napi.js, SHARP_WASM_VERSION.)

// CIE Lab (D65) to sRGB, 0-255 (sharp 0.33's tint is a colour, 0.32's a chroma).
const labToSrgb = (L, a, b) => {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const f = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = 0.95047 * f(fx), Y = 1.0 * f(fy), Z = 1.08883 * f(fz);
  const lin = [3.2406 * X - 1.5372 * Y - 0.4986 * Z, -0.9689 * X + 1.8758 * Y + 0.0415 * Z, 0.0557 * X - 0.204 * Y + 1.057 * Z];
  return lin.map((c) => Math.min(255, Math.max(0, 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))));
};

export function sharp032Binding(ctx, libvips, wasm) {
  const options = (o) => {
    const x = Object.assign({}, o);
    x.colourspacePipeline = o.colourspaceInput ?? "last";
    x.keepMetadata = o.withMetadata ? 0b11111 : 0;
    x.withIccProfile = o.withMetadata ? o.withMetadataIcc || "srgb" : "";
    x.withExif = o.withMetadataStrs ?? {};
    x.withExifMerge = true;
    x.tint = (o.tintA ?? 128) === 128 && (o.tintB ?? 128) === 128 ? [-1, 0, 0, 0] : [...labToSrgb(50, o.tintA, o.tintB), 255];
    x.trimThreshold = o.trimThreshold > 0 ? o.trimThreshold : -1;
    for (const [k, v] of [["trimLineArt", false], ["minAmpl", 0.2], ["precision", "integer"], ["tiffMiniswhite", false], ["heifBitdepth", 8], ["unflatten", false], ["webpPreset", "default"]]) x[k] ??= v;
    for (const k of ["colourspaceInput", "withMetadata", "withMetadataIcc", "withMetadataStrs", "tintA", "tintB"]) delete x[k];
    return x;
  };
  const binding = Object.create(null);
  for (const k of Object.keys(wasm)) binding[k] = wasm[k];
  binding.pipeline = (o, callback) => wasm.pipeline(options(o), callback);
  binding.libvipsVersion = () => { if (libvips) return libvips; const v = wasm.libvipsVersion(); return typeof v === "string" ? v : v.semver; };
  return binding;
}
