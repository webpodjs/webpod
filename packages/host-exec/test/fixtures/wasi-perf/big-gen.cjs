//: a directory of 20000 files (node_modules/.pnpm's size).
const fs = require("fs");
fs.rmSync("big", { recursive: true, force: true });
fs.mkdirSync("big");
for (let i = 0; i < 20000; i++) fs.writeFileSync("big/f" + i, "");
console.log("files", fs.readdirSync("big").length);
