// Each napi-rs package once (sync and async APIs), results in dist/result.txt.
const fs = require("fs"), path = require("path");
const out = [];
const step = async (name, f) => { try { out.push(name + ": " + JSON.stringify(await f())); } catch (e) { out.push(name + ": ERROR " + (e && e.message)); } };
(async () => {
  const src = fs.readFileSync("src/a.ts", "utf8");
  await step("oxc-parser sync", () => { const r = require("oxc-parser").parseSync("a.ts", src); return [r.program.body.length, r.errors.length, r.module.staticImports.map((i) => i.moduleRequest.value)]; });
  await step("oxc-parser async", async () => { const r = await require("oxc-parser").parse("a.ts", src); return r.program.body.map((n) => n.type); });
  await step("oxc-resolver", () => { const { ResolverFactory } = require("oxc-resolver"); const r = new ResolverFactory({ extensions: [".ts", ".js"] }); return [path.relative(process.cwd(), r.sync(path.resolve("src"), "./b").path), path.relative(process.cwd(), r.sync(process.cwd(), "oxc-parser").path)]; });
  await step("oxc-resolver async", async () => { const { ResolverFactory } = require("oxc-resolver"); const r = await new ResolverFactory({}).async(process.cwd(), "oxc-transform"); return path.relative(process.cwd(), r.path); });
  await step("unrs-resolver", () => { const { ResolverFactory } = require("unrs-resolver"); return path.relative(process.cwd(), new ResolverFactory({ extensions: [".ts"] }).sync(path.resolve("src"), "./b").path); });
  await step("oxc-transform", () => { const r = require("oxc-transform").transformSync("a.ts", src, { typescript: {} }); return [r.code, r.errors.length]; });
  await step("astro compiler", async () => { const c = await import("@astrojs/compiler-rs"); const r = await (c.transform ?? c.default.transform)(fs.readFileSync("src/page.astro", "utf8"), { filename: "page.astro" }); return [typeof r.code, r.code.includes("Hello")]; });
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/result.txt", out.join("\n") + "\n");
  console.log(out.join("\n"));
})();
