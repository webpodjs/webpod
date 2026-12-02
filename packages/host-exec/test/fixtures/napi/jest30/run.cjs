// Runs jest in band and writes what is stable across runs (the test results) to dist/. --no-watchman: the test
// harness has no guest, and a command it cannot run exits 127 there instead of failing with ENOENT.
const { spawnSync } = require("child_process"), fs = require("fs");
fs.rmSync("jest.json", { force: true });
const r = spawnSync(process.execPath, ["node_modules/jest/bin/jest.js", "--ci", "--runInBand", "--no-watchman", "--json", "--outputFile=jest.json"], { stdio: "inherit" });
const j = JSON.parse(fs.readFileSync("jest.json", "utf8"));
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/result.txt", [r.status, j.numPassedTests, j.numFailedTests, ...j.testResults.flatMap((t) => t.assertionResults.map((a) => a.status + " " + a.title))].join("\n") + "\n");
process.exit(r.status);
