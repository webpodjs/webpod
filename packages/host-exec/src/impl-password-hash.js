// Password hashing addons (node-gyp, no wasm build of their own) in host mode: their bindings below the packages' own
// JS, on mature implementations fetched like the wasm substitutes (impl-napi.js): bcrypt's (src/bcrypt_node.cc) on
// bcryptjs, the same algorithm in JS; argon2's (argon2.cpp, 0.40 and up) on @node-rs/argon2's wasm32-wasi build, the
// RustCrypto argon2 crate (the same hashes as the reference C code).

// bcrypt 5.x/6.x's binding: gen_salt_sync, encrypt_sync, compare_sync, get_rounds and their callback forms, with the
// native code's checks and errors (ValidateSalt: version 2, minor a or b, rounds 4 to 31, a 22 character salt).
// Its async forms are bcryptjs's, which compute in slices between event loop turns, as native's run on the thread pool.
// A Buffer password is its UTF-8 text (bcryptjs takes strings); one that is not UTF-8 is HostUnsupported.
export function bcryptBinding(ctx, bc) {
  const unsupported = (what) => ctx.unsupported?.("bcrypt's " + what) ?? new Error("webpod: bcrypt's " + what + " is not supported in host mode");
  const td = new TextDecoder("utf-8", { fatal: true });
  const text = (v) => {
    if (typeof v === "string") return v;
    if (ArrayBuffer.isView(v)) {
      try { return td.decode(v); } catch { throw unsupported("a password Buffer that is not UTF-8"); }
    }
    return String(v);
  };
  const SALT = /^\$2[ab]?\$(\d\d)\$/;
  const validSalt = (s) => {
    const m = typeof s === "string" && SALT.exec(s);
    if (!m) return false;
    const n = Number(m[1]);
    return n >= 4 && n <= 31 && Math.floor((s.length - m[0].length) * 3 / 4) >= 16;
  };
  const INVALID_SALT = "Invalid salt. Salt must be in the form of: $Vers$log2(NumRounds)$saltvalue";
  const args = (n, got) => { if (got < n) throw new TypeError(n + " argument" + (n > 1 ? "s" : "") + " expected"); };
  const genSalt = (minor, rounds, seed, which) => {
    if (typeof minor !== "string") throw new TypeError("First argument must be a string");
    if (!ArrayBuffer.isView(seed) || seed.length !== 16) throw new TypeError(which + " argument must be a 16 byte Buffer");
    let r = Math.trunc(Number(rounds)) | 0;
    r = r < 4 ? 4 : r > 31 ? 31 : r;
    return "$2" + minor[0] + "$" + String(r).padStart(2, "0") + "$" + bc.encodeBase64(Array.from(seed), 16);
  };
  const hashSync = (pw, salt) => bc.hashSync(pw, salt.slice(0, 29));
  const compareSync = (pw, hash) => validSalt(hash) && hashSync(pw, hash) === hash;
  return {
    gen_salt_sync(minor, rounds, seed) { args(3, arguments.length); return genSalt(minor, rounds, seed, "Third"); },
    gen_salt(minor, rounds, seed, cb) {
      args(4, arguments.length);
      const salt = genSalt(minor, rounds, seed, "Second");
      setImmediate(() => cb(undefined, salt));
    },
    encrypt_sync(data, salt) {
      args(2, arguments.length);
      const pw = text(data);
      if (!validSalt(String(salt))) throw new Error(INVALID_SALT);
      return hashSync(pw, String(salt));
    },
    encrypt(data, salt, cb) {
      args(3, arguments.length);
      const pw = text(data);
      salt = String(salt);
      if (!validSalt(salt)) { setImmediate(() => cb(new Error(INVALID_SALT))); return; }
      bc.hash(pw, salt.slice(0, 29), (err, h) => cb(err ?? undefined, err ? undefined : h));
    },
    compare_sync(data, hash) { args(2, arguments.length); return compareSync(text(data), String(hash)); },
    compare(data, hash, cb) {
      args(3, arguments.length);
      const pw = text(data);
      hash = String(hash);
      if (!validSalt(hash)) { setImmediate(() => cb(undefined, false)); return; }
      bc.hash(pw, hash.slice(0, 29), (err, h) => cb(err ?? undefined, err ? undefined : h === hash));
    },
    get_rounds(hash) {
      args(1, arguments.length);
      const m = SALT.exec(String(hash));
      const n = m ? Number(m[1]) : 0;
      if (!n) throw new Error("invalid hash provided");
      return n;
    },
  };
}

// argon2 0.40 and up: hash({ password, salt, secret, data, hashLength, m, t, p, version, type }) -> Promise<Buffer>, the
// raw hash (the package's JS makes the PHC string). @node-rs/argon2's hashRaw takes the same parameters, but no
// associated data: a hash with some (associatedData, rare) is HostUnsupported.
export function argon2Binding(ctx, rs) {
  const unsupported = (what) => ctx.unsupported?.("argon2's " + what) ?? new Error("webpod: argon2's " + what + " is not supported in host mode");
  const { Buffer } = ctx.requireBuiltin("buffer");
  return {
    hash(o) {
      if (arguments.length !== 1) throw new TypeError("Hash: expected 1 argument");
      return (async () => {
        if (o.data?.length) throw unsupported("associated data (@node-rs/argon2 has none)");
        const raw = await rs.hashRaw(o.password, {
          salt: o.salt, secret: o.secret?.length ? o.secret : undefined, outputLen: Number(o.hashLength),
          memoryCost: Number(o.m), timeCost: Number(o.t), parallelism: Number(o.p),
          algorithm: Number(o.type), version: Number(o.version) === 0x10 ? 0 : 1,
        });
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      })();
    },
  };
}
