// node_modules (its entries, links' targets, files' sizes and modes) and yarn.lock, hashed: yarn 1 from the
// read-only tree makes what native yarn 1 makes. Not .yarn-integrity (its systemParams name node's ABI).
const fs = require("fs"), crypto = require("crypto");
const out = [];
const walk = (d) => {
  for (const n of fs.readdirSync(d).sort()) {
    const p = d + "/" + n;
    if (p === "node_modules/.yarn-integrity") continue;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) out.push(p + " -> " + fs.readlinkSync(p));
    else if (st.isDirectory()) { out.push(p + "/"); walk(p); }
    else out.push(p + " " + st.size + " " + (st.mode & 0o777).toString(8));
  }
};
walk("node_modules");
const h = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
console.log("node_modules " + out.length + " " + h(out.join("\n")) + ", yarn.lock " + h(fs.readFileSync("yarn.lock")));
