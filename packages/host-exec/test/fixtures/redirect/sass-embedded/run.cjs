// sass-embedded (its compiler a native executable it speaks to over stdio): the async and the sync API; the CSS
// goes to dist/.
const sass = require("sass-embedded"), fs = require("fs");
(async () => {
  fs.mkdirSync("dist", { recursive: true });
  let t = Date.now();
  const a = await sass.compileAsync("src/a.scss", { silenceDeprecations: ["color-functions", "global-builtin"] });
  console.log("compileAsync", Date.now() - t, "ms");
  t = Date.now();
  const b = sass.compileString(".x { y: 1 + 2; }");
  console.log("compileString (sync)", Date.now() - t, "ms");
  fs.writeFileSync("dist/a.css", a.css + "\n");
  fs.writeFileSync("dist/b.css", b.css + "\n");
  fs.writeFileSync("dist/info.txt", sass.info.split("\t")[1] + "\n");
})().catch((e) => { console.error(e); process.exit(1); });
