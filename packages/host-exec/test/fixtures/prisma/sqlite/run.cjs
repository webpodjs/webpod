// prisma 7: prisma generate, the prisma-client generator into dist/generated. Before it, prisma makes sure its
// schema engine binary is installed, else downloads it (host mode: compat.js names webpod's instead, no download).
const { execFileSync } = require("child_process"), fs = require("fs");
const prisma = (...a) => execFileSync(process.execPath, ["node_modules/prisma/build/index.js", ...a], { stdio: ["ignore", "inherit", "inherit"] });
fs.rmSync("dist", { recursive: true, force: true });
prisma("generate");
