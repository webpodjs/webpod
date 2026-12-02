// vite dev with @vitejs/plugin-react-swc: the transformed App.tsx and main.tsx as the dev server serves them go to dist/.
const { spawn } = require("child_process"), fs = require("fs");
const port = 5180 + Math.floor(Math.random() * 100);
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--port", String(port), "--strictPort"], { stdio: ["ignore", "pipe", "inherit"] });
let out = "";
const t = Date.now();
vite.stdout.on("data", async (d) => {
  out += d;
  if (!/ready in/.test(out) || vite.done) return;
  vite.done = true;
  try {
    fs.mkdirSync("dist", { recursive: true });
    for (const p of ["/src/App.tsx", "/src/main.tsx"]) {
      const r = await fetch("http://localhost:" + port + p);
      // Without what differs from run to run and from machine to machine: the project's absolute path, the dep
      // optimizer's ?v= hash, and the inline source map (it names the path); the source map's mappings separately.
      const text = await r.text(), map = /\/\/# sourceMappingURL=data:application\/json;base64,(\S+)/.exec(text);
      const code = text.split(process.cwd()).join("<root>").replace(/\?v=[0-9a-f]{8}/g, "?v=H").replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");
      fs.writeFileSync("dist/" + p.split("/").pop() + ".js", r.status + "\n" + code);
      if (map) fs.writeFileSync("dist/" + p.split("/").pop() + ".mappings", JSON.parse(Buffer.from(map[1], "base64").toString()).mappings + "\n");
    }
    console.log("dev: served in", Date.now() - t, "ms");
  } catch (e) { console.error(e); process.exitCode = 1; }
  vite.kill("SIGTERM");
});
vite.on("exit", () => process.exit());
