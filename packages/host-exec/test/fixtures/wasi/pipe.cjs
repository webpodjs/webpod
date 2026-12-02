//: WASI programs reading their stdin through a pipe: jq, sqlite3's shell, CPython's input().
const cp = require("child_process");
const run = (args, input) => { const r = cp.spawnSync(process.execPath, ["run.mjs", ...args], { input, encoding: "utf8" }); return JSON.stringify(r.stdout) + " " + r.status; };
const which = process.argv[2] ?? "all";
if (which === "all" || which === "jq") {
  console.log("jq .a", run(["jq.wasm", ".a"], '{"a":1,"b":[1,2]}'));
  console.log("jq map", run(["jq.wasm", "-c", ".b|map(.*2)"], '{"a":1,"b":[1,2]}\n{"b":[5]}\n'));
  console.log("jq no input", run(["jq.wasm", "-n", "[1,2]|add"], ""));
}
if (which === "all" || which === "sqlite") console.log("sqlite shell", run(["sqlite.wasm"], "select 1+1;\n.mode line\nselect 6*7 as x;\n.quit\n"));
if (which === "python") {
  console.log("input", run(["cpython/python.wasm", "-c", "print(input().upper()); print(input())"], "hello\nworld\n"));
  console.log("stdin read", run(["cpython/python.wasm", "-c", "import sys; d = sys.stdin.read(); print(len(d), d.count('x'))"], "x".repeat(100000) + "\n"));
  console.log("eof", run(["cpython/python.wasm", "-c", "\ntry:\n  input()\nexcept EOFError:\n  print('EOFError')"], ""));
}
