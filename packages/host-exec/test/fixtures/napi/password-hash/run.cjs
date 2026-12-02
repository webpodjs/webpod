// bcrypt and argon2 on their host bindings (impl-password-hash.js): hashes of fixed salts, which native's must equal,
// the checks' errors, random salts' verifications; the lines go to dist/result.txt.
const fs = require("fs");
const out = [];
const log = (...a) => out.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
const run = (label, f) => { try { log(label, f()); } catch (e) { log(label, "throws", e.constructor.name, e.message); } };
const runA = async (label, f) => { try { log(label, await f()); } catch (e) { log(label, "rejects", e.constructor.name, e.message); } };
(async () => {
  const t = Date.now();
  const b = require("bcrypt");
  const salt = "$2b$10$abcdefghijklmnopqrstuu";
  run("bcrypt hashSync", () => b.hashSync("hunter2", salt));
  run("bcrypt 2a", () => b.hashSync("hunter2", "$2a$04$abcdefghijklmnopqrstuu"));
  run("bcrypt unicode", () => b.hashSync("pässwörd ✓ 密码", "$2b$05$abcdefghijklmnopqrstuu"));
  run("bcrypt 100 bytes", () => b.hashSync("x".repeat(100), "$2b$04$abcdefghijklmnopqrstuu"));
  run("bcrypt 72 = 73", () => b.hashSync("y".repeat(72), "$2b$04$abcdefghijklmnopqrstuu") === b.hashSync("y".repeat(73), "$2b$04$abcdefghijklmnopqrstuu"));
  run("bcrypt Buffer", () => b.hashSync(Buffer.from("hunter2"), salt));
  for (const s of ["$2c$10$abcdefghijklmnopqrstuu", "$2b$10$abc", "$2b$03$abcdefghijklmnopqrstuu", "$2y$10$abcdefghijklmnopqrstuu"]) run("bcrypt salt " + s, () => b.hashSync("x", s));
  run("bcrypt genSaltSync", () => { const s = b.genSaltSync(6); return [s.length, s.slice(0, 7)]; });
  run("bcrypt genSaltSync a 2 / 40", () => [b.genSaltSync(2, "a").slice(0, 7), b.genSaltSync(40).slice(0, 7)]);
  run("bcrypt genSaltSync c", () => b.genSaltSync(5, "c"));
  const h = b.hashSync("pw", b.genSaltSync(5));
  run("bcrypt compareSync", () => [b.compareSync("pw", h), b.compareSync("pW", h), b.compareSync("pw", "nonsense"), b.compareSync("pw", "")]);
  run("bcrypt getRounds", () => [b.getRounds(h), b.getRounds(salt)]);
  run("bcrypt getRounds bad", () => b.getRounds("$2b$xx$"));
  await runA("bcrypt hash", () => b.hash("hunter2", salt));
  await runA("bcrypt hash rounds", async () => { const x = await b.hash("pw", 5); return [x.length, x.slice(0, 7), await b.compare("pw", x), await b.compare("px", x)]; });
  await runA("bcrypt hash bad salt", () => b.hash("x", "$2b$10$abc"));
  await runA("bcrypt genSalt", async () => (await b.genSalt(7, "a")).slice(0, 7));
  await runA("bcrypt compare bad", () => b.compare("pw", "garbage"));
  await new Promise((res) => b.hash("cb", salt, (err, r) => { log("bcrypt hash cb", String(err), r); res(); }));
  await new Promise((res) => b.compare("cb", b.hashSync("cb", salt), (err, r) => { log("bcrypt compare cb", String(err), r); res(); }));
  await new Promise((res) => b.genSalt(4, (err, r) => { log("bcrypt genSalt cb", String(err), r.slice(0, 7), r.length); res(); }));

  //: the native binding's reading of its arguments, case by case.
  // A lone surrogate is U+FFFD there (napi's UTF-8); native hashes of such passwords verify.
  run("bcrypt lone surrogate", () => [b.hashSync("a\uD800b", salt), b.hashSync("a\uFFFDb", salt) === b.hashSync("a\uD800b", salt), b.hashSync(Buffer.from("x\uDC00"), "$2a$04$abcdefghijklmnopqrstuu")]);
  run("bcrypt lone surrogate, native hashes", () => [b.compareSync("p\uD83Dq", "$2b$05$0123456789abcdefghijkegS9GadAGvJfCArDHNC1h0iKAgJ60vNy"), b.compareSync("p\uFFFDq", "$2b$05$0123456789abcdefghijkegS9GadAGvJfCArDHNC1h0iKAgJ60vNy"), b.compareSync("\uDC00x\uD800", "$2b$04$9T0hsAQBum1gVRPdAQNt5eCH.cbq6Ygmgc62zJvMSPzNr8z1cmLfi")]);
  // Rounds: 31 is no valid salt ((uint8_t)1 << 31 is negative there), gen_salt's are a u_int8_t then 4 to 31.
  run("bcrypt rounds 31", () => [b.compareSync("x", "$2b$31$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234"), b.getRounds("$2b$31$abcdefghijklmnopqrstuu")]);
  run("bcrypt hashSync rounds 31", () => b.hashSync("x", "$2b$31$abcdefghijklmnopqrstuu"));
  run("bcrypt genSaltSync rounds", () => [256, 260, 1e10, -1, 255, 32, 3.9].map((r) => b.genSaltSync(r).slice(0, 7)));
  run("bcrypt hashSync 256 rounds", () => { const x = b.hashSync("x", 256); return [x.slice(0, 7), b.compareSync("x", x)]; });
  run("bcrypt hashSync -1 rounds", () => b.hashSync("x", -1));
  // A salt or hash is a C string; a hash whose salt has characters outside bcrypt's base64 compares false.
  const H = b.hashSync("pw", "$2b$04$abcdefghijklmnopqrstuu");
  run("bcrypt C strings", () => [b.compareSync("pw", H + "\0garbage"), b.hashSync("pw", "$2b$04$abcdefghijklmnopqrstuu\0zz") === H, b.getRounds("$2b$07\0$")]);
  run("bcrypt broken hashes", () => [b.compareSync("pw", "$2b$04$!!!!!!!!!!!!!!!!!!!!!!" + H.slice(29)), b.compareSync("pw", "$2b$04$abcdefghij!lmnopqrstuu" + H.slice(29)), b.compareSync("pw", H.slice(0, 40))]);
  await runA("bcrypt broken hash async", () => b.compare("pw", "$2b$04$!!!!!!!!!!!!!!!!!!!!!!" + H.slice(29)));
  // $2a$'s and $2$'s key length is a u_int8_t: 255 bytes and more wrap (the 2a bug); $2b$'s is 72.
  const seq = (n) => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + ((i * 7) % 26))).join("");
  for (const n of [254, 255, 256, 300, 326, 327, 511, 512]) run("bcrypt 2a " + n + " bytes", () => b.hashSync(seq(n), "$2a$04$abcdefghijklmnopqrstuu"));
  for (const n of [255, 256, 300, 512]) run("bcrypt 2 " + n + " bytes", () => b.hashSync(seq(n), "$2$04$abcdefghijklmnopqrstuu"));
  for (const n of [255, 300]) run("bcrypt 2b " + n + " bytes", () => b.hashSync(seq(n), "$2b$04$abcdefghijklmnopqrstuu"));
  run("bcrypt 2a 301 bytes, characters of 2", () => b.hashSync("é".repeat(150) + "x", "$2a$04$abcdefghijklmnopqrstuu"));
  run("bcrypt 2a 300 bytes, a native hash", () => [b.compareSync(seq(300), "$2a$04$a/zve7hsotzuAwOgBK.Da.uc6lL7T1xOiL8n2r7zccl.yamciqpnm"), b.compareSync(seq(45), "$2a$04$a/zve7hsotzuAwOgBK.Da.uc6lL7T1xOiL8n2r7zccl.yamciqpnm")]);
  await runA("bcrypt 2a 300 bytes async", () => b.hash(seq(300), "$2a$04$abcdefghijklmnopqrstuu"));
  // ValidateSalt's atoi rounds and version character, bcrypt_get_rounds' parse.
  for (const s of ["$2b$ 4$abcdefghijklmnopqrstuu", "$2b$+4$abcdefghijklmnopqrstuu", "$2b$4x$abcdefghijklmnopqrstuu", "$1$04$abcdefghijklmnopqrstuu", "$2b$-4$abcdefghijklmnopqrstuu"]) run("bcrypt salt " + JSON.stringify(s), () => b.hashSync("x", s));
  run("bcrypt getRounds loose", () => ["$2b$05", "$2b$5$x", "$3b$05$", "$2b$+5$", "$2b$-4$x", "$$"].map((h) => { try { return b.getRounds(h); } catch (e) { return e.message; } }));

  //: asynchronous hashes at once (a Worker pool on the host): each callback gets its own.
  await runA("bcrypt concurrent", async () => {
    const hs = await Promise.all(Array.from({ length: 12 }, (_, i) => b.hash("pw" + i, "$2b$05$abcdefghijklmnopqrstuu")));
    const cs = await Promise.all(hs.map((h, i) => b.compare("pw" + (i % 3 ? i : i + 1), h)));
    const cb = await new Promise((res) => { let n = 0; const out = []; for (let i = 0; i < 6; i++) b.compare("pw" + i, hs[i], (err, ok) => { out[i] = String(err) + ok; if (++n === 6) res(out.join(",")); }); });
    return [hs.map((h) => h.slice(29, 35)).join(","), cs.join(","), cb, b.compareSync("pw3", hs[3])];
  });

  const a = require("argon2");
  const s16 = Buffer.from("0123456789abcdef");
  const hex = async (o) => (await a.hash("hunter2", { raw: true, salt: s16, ...o })).toString("hex");
  await runA("argon2id", () => a.hash("hunter2", { salt: s16 }));
  await runA("argon2i", () => a.hash("hunter2", { salt: s16, type: a.argon2i, memoryCost: 4096, timeCost: 3, parallelism: 2 }));
  await runA("argon2d 64", () => a.hash("hunter2", { salt: s16, type: a.argon2d, memoryCost: 2048, timeCost: 2, parallelism: 1, hashLength: 64 }));
  await runA("argon2 v0x10", () => hex({ version: 0x10, memoryCost: 1024, timeCost: 2, parallelism: 1 }));
  await runA("argon2 secret", () => hex({ secret: Buffer.from("pepper"), memoryCost: 1024, timeCost: 2, parallelism: 1 }));
  await runA("argon2 unicode p4", () => a.hash("pässwörd ✓", { salt: s16, memoryCost: 8192, timeCost: 2, parallelism: 4 }));
  await runA("argon2 raw 16", () => hex({ hashLength: 16, memoryCost: 1024, timeCost: 2, parallelism: 1 }));
  const ah = await a.hash("pw");
  await runA("argon2 verify", async () => [ah.slice(0, 31), await a.verify(ah, "pw"), await a.verify(ah, "px")]);
  await runA("argon2 verify secret", async () => { const x = await a.hash("pw", { secret: Buffer.from("s") }); return [await a.verify(x, "pw", { secret: Buffer.from("s") }), await a.verify(x, "pw")]; });
  run("argon2 needsRehash", () => [a.needsRehash(ah), a.needsRehash(ah, { timeCost: 4 })]);
  await runA("argon2 memoryCost 1", () => a.hash("x", { memoryCost: 1 }));
  //: argon2_ctx's errors.
  await runA("argon2 hashLength 0", () => hex({ hashLength: 0, memoryCost: 1024, timeCost: 2, parallelism: 1 }));
  await runA("argon2 type 3", () => hex({ type: 3, memoryCost: 1024, timeCost: 2, parallelism: 1 }));
  await runA("argon2 salt 7", () => a.hash("x", { salt: Buffer.alloc(7), memoryCost: 1024, timeCost: 2, parallelism: 1 }));
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/result.txt", out.join("\n") + "\n");
  console.log(out.join("\n"), "\n" + (Date.now() - t) + " ms");
})().catch((e) => { console.error(e); process.exit(1); });
