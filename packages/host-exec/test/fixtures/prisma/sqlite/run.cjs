// prisma 7: prisma generate (the prisma-client generator, into dist/generated), then the schema engine's
// commands on SQLite (dev.db): db push, db execute, migrate diff, db pull, migrate reset, migrate dev, migrate status.
// dist/result.txt: their output and the database's tables and rows after some, without times, timestamps and ids.
// Before each command prisma makes sure its schema engine binary is installed, else downloads it (host mode: compat.js
// names webpod's instead, the engine's wasm build).
const { execFileSync } = require("child_process"), fs = require("fs");
const env = { ...process.env, CHECKPOINT_DISABLE: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1" };
const out = [];
const prisma = (...a) => {
  const text = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", ...a], { env, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  out.push("$ prisma " + a.join(" "), text.replace(/ in \d+(?:\.\d+)?m?s\b/g, " in -").replace(/\d{14}_/g, "<ts>_"));
};
const dump = (when) => {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync("dev.db");
  out.push("# dev.db " + when);
  for (const r of db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all()) out.push(JSON.stringify(r));
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const rows = db.prepare("SELECT * FROM " + JSON.stringify(name)).all();
    out.push(name + " " + JSON.stringify(name === "_prisma_migrations" ? rows.map((r) => [r.migration_name.replace(/\d{14}_/, "<ts>_"), r.logs, r.rolled_back_at, r.applied_steps_count, r.finished_at !== null]) : rows));
  }
  db.close();
};
for (const p of ["dist", "dev.db", "prisma/migrations"]) fs.rmSync(p, { recursive: true, force: true });
prisma("generate");
prisma("db", "push");
dump("after db push");
fs.writeFileSync("dist/insert.sql", "INSERT INTO User (email, name) VALUES ('a@example.com', 'A'), ('b@example.com', NULL);\nINSERT INTO Post (title, authorId, createdAt) VALUES ('Hello', 1, '2026-01-02 03:04:05');\n");
prisma("db", "execute", "--file", "dist/insert.sql");
dump("after db execute");
prisma("migrate", "diff", "--from-empty", "--to-schema", "prisma/schema.prisma", "--script");
prisma("db", "pull", "--print");
prisma("migrate", "reset", "--force");
dump("after migrate reset");
prisma("migrate", "dev", "--name", "init");
for (const d of fs.readdirSync("prisma/migrations").sort()) {
  const p = "prisma/migrations/" + d;
  out.push("# " + p.replace(/\d{14}_/, "<ts>_"), fs.statSync(p).isDirectory() ? fs.readFileSync(p + "/migration.sql", "utf8") : fs.readFileSync(p, "utf8"));
}
dump("after migrate dev");
prisma("migrate", "status");
fs.writeFileSync("dist/result.txt", out.join("\n") + "\n");
