//: a repository's work tree of 2000 files (20 directories of 100, two levels), fresh.
const fs = require("fs");
fs.rmSync("repo", { recursive: true, force: true });
for (let d = 0; d < 20; d++) {
  const dir = "repo/src/m" + d + "/sub";
  fs.mkdirSync(dir, { recursive: true });
  for (let f = 0; f < 100; f++) fs.writeFileSync((f % 2 ? dir : "repo/src/m" + d) + "/f" + f + ".txt", "hello " + d + " " + f + "\n" + (f % 13 === 0 ? "needle\n" : ""));
}
console.log("files", 2000);
