// Password hashing addons (node-gyp, no wasm build of their own) in host mode: their bindings below the packages' own
// JS, on mature implementations fetched like the wasm substitutes (impl-napi.js): bcrypt's (src/bcrypt_node.cc) on
// bcryptjs, the same algorithm in JS; argon2's (argon2.cpp, 0.40 and up) on @node-rs/argon2's wasm32-wasi build, the
// RustCrypto argon2 crate (the same hashes as the reference C code).

// What host mode cannot do: before the program's first side effect, the process falls back to the guest now, whatever
// catches the error (a server's request handler; argon2's is a promise's rejection); after it, the error, which ends
// the process unless the program catches it.
const fallback = (ctx, what) => {
  ctx.host?.forceFallback?.(what);
  return ctx.unsupported?.(what) ?? new Error("webpod: " + what + " is not supported in host mode");
};

// bcrypt's asynchronous hashes on Web Workers, as native's run on libuv's thread pool: UV_THREADPOOL_SIZE of
// them (4), started as the work needs them, each running bcryptjs's hashSync on what the binding gives it. The process
// waits for the hashes it asked for, not for the Workers (idle ones keep nothing alive). hash(pw, salt, cb) is false
// without Workers (no bcryptjs source, a thread that cannot start one): the caller hashes on the process's thread then.
function hashPool(ctx, source) {
  const size = Math.max(1, Math.min(Number(ctx.host?.env?.UV_THREADPOOL_SIZE) | 0 || 4, 1024));
  const script = source + "\n;self.onmessage = (e) => { const { id, pw, salt } = e.data; let r; try { r = { id, h: globalThis.bcrypt.hashSync(pw, salt) }; } catch (err) { r = { id, err: String((err && err.message) || err) }; } self.postMessage(r); };\n";
  const idle = [], queue = [];
  let started = 0, nextId = 1, broken = !source || !ctx.host?.threadWorker;
  const done = (job, err, h) => ctx.loop.callback(() => { ctx.loop.unref(); job.cb(err, h); });
  // A Worker that failed (it did not start): its job, and the queued ones, on the process's thread.
  const onThread = (job) => ctx.loop.callback(() => { ctx.loop.unref(); job.thread(); });
  const start = () => {
    let w;
    try { w = ctx.host.threadWorker(script); } catch { broken = true; return null; }
    started++;
    ctx.host.trace?.("bcrypt", "hash pool: Worker " + started + " of " + size);
    w.onmessage = (e) => {
      const job = w.job;
      w.job = null;
      idle.push(w);
      next();
      if (job && e.data.id === job.id) done(job, e.data.err === undefined ? undefined : new Error(e.data.err), e.data.h);
    };
    w.onerror = (e) => {
      e.preventDefault?.();
      broken = true;
      const job = w.job;
      w.job = null;
      if (job) onThread(job);
      for (const q of queue.splice(0)) onThread(q);
    };
    return w;
  };
  const next = () => {
    while (queue.length && !broken) {
      const w = idle.pop() ?? (started < size ? start() : null);
      if (!w) break;
      const job = queue.shift();
      w.job = job;
      w.postMessage({ id: job.id, pw: job.pw, salt: job.salt });
    }
    if (broken) for (const q of queue.splice(0)) onThread(q);
  };
  return {
    get workers() { return started; },
    hash(pw, salt, cb, thread) {
      if (broken) return false;
      ctx.loop.ref();
      queue.push({ id: nextId++, pw, salt, cb, thread });
      next();
      return true;
    },
  };
}

// bcrypt 5.x/6.x's binding (src/bcrypt_node.cc, src/bcrypt.cc): gen_salt_sync, encrypt_sync, compare_sync,
// get_rounds and their callback forms on bcryptjs, reading their arguments as the native code does: a salt or a
// hash is the C string of its UTF-8 (up to a NUL); ValidateSalt's checks (a version character up to '2', minor a, b or
// none, atoi's rounds from 4 to 30, as (uint8_t)1 << 31 is negative there, 16 bytes of salt); gen_salt's rounds a
// u_int8_t then 4 to 31; bcrypt_get_rounds' parse; and the key bcrypt() takes: the password's bytes (a string's UTF-8,
// a lone surrogate U+FFFD, as napi's), $2b$'s at most 72 and its NUL, $2a$'s and $2$'s length a u_int8_t (the $2a$
// wraparound: a password of 255 bytes and more is its first (length mod 256) bytes, or its first byte again and again).
// compare is constant-time (bcryptjs's safeStringCompare) and false for a hash it cannot take, as native's.
// The async forms run on Web Workers, as native's on the thread pool (hashPool; without them bcryptjs's slices between
// event loop turns, on the process's thread). What bcryptjs cannot take, as it hashes a string's UTF-8, is HostUnsupported: a password Buffer that is not
// UTF-8, a wrapped key cut in a character, a salt with characters outside bcrypt's base64 (native's hash of it reads
// uninitialized bytes).
export function bcryptBinding(ctx, bc, source) {
  const unsupported = (what) => fallback(ctx, "bcrypt's " + what);
  const te = new TextEncoder(), td = new TextDecoder("utf-8", { fatal: true });
  const INVALID_SALT = "Invalid salt. Salt must be in the form of: $Vers$log2(NumRounds)$saltvalue";
  const args = (n, got) => { if (got < n) throw new TypeError(n + " argument" + (n > 1 ? "s" : "") + " expected"); };
  // The password's bytes (the binding's std::string data): a Buffer's own, a string's UTF-8.
  const bytesOf = (v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : te.encode(String(v)));
  const text = (b, what) => { try { return td.decode(b); } catch { throw unsupported(what); } };
  // A salt's or a hash's c_str(): its UTF-8 up to the first NUL.
  const cstr = (v) => { const b = te.encode(String(v)), i = b.indexOf(0); return i < 0 ? b : b.subarray(0, i); };
  const atoi = (b, i) => {
    while (b[i] === 32 || (b[i] >= 9 && b[i] <= 13)) i++;
    const neg = b[i] === 45;
    if (neg || b[i] === 43) i++;
    let n = 0;
    while (b[i] >= 48 && b[i] <= 57) n = (n * 10 + b[i++] - 48) | 0;
    return neg ? -n | 0 : n;
  };
  // ValidateSalt: { minor (a character code, 0 for none), rounds, rest: the bytes after the rounds' "$" }, or null.
  const parse = (salt) => {
    const b = cstr(salt);
    if (b[0] !== 36 || b[1] === undefined || b[1] > 0x32) return null;
    let p = 1, minor = 0;
    if (b[2] !== 36) {
      if (b[2] !== 97 && b[2] !== 98) return null;
      minor = b[2];
      p = 2;
    }
    p += 2;
    if (b[p + 2] !== 36) return null;
    const rounds = atoi(b, p);
    if (rounds > 31 || rounds < 0 || (1 << rounds) < 16) return null;
    const rest = b.subarray(p + 3);
    return Math.floor((rest.length * 3) / 4) < 16 ? null : { minor, rounds, rest };
  };
  const B64 = /^[./A-Za-z0-9]{22}/;
  const saltText = (s) => B64.exec(String.fromCharCode(...s.rest.subarray(0, 22)))?.[0];
  // bcrypt()'s key and bcryptjs's salt for it: [password, salt, the hash's prefix when bcryptjs's is another's].
  const keyed = (data, s, chars) => {
    const key = bytesOf(data), L = key.length, minor = s.minor ? String.fromCharCode(s.minor) : "";
    const rounds = "$" + String(s.rounds).padStart(2, "0") + "$" + chars;
    // The key stream is 72 bytes of the key, cycled: a wrapped length of 72 or more is the same as bcryptjs's.
    const k = (L + (s.minor ? 1 : 0)) & 0xff;
    const wrapped = (s.minor === 97 ? L >= 255 : s.minor === 0 && L >= 256) && k < 72;
    if (!wrapped) return [text(key, "a password Buffer that is not UTF-8"), "$2" + minor + rounds, null];
    // The wrapped key, without the NUL bcryptjs adds for $2a$: hashed as $2$'s, then named $2a$ again.
    return [text(key.subarray(0, k || 1), "$2" + minor + "$ key of " + L + " bytes cut in a character"), "$2" + rounds, "$2" + minor];
  };
  const named = (h, prefix) => (prefix ? prefix + h.slice(2) : h);
  const pool = hashPool(ctx, source);
  const encryptSync = (data, s) => {
    const chars = saltText(s);
    if (!chars) throw unsupported("salt with characters outside its base64");
    const [pw, salt, prefix] = keyed(data, s, chars);
    return named(bc.hashSync(pw, salt), prefix);
  };
  const encryptAsync = (data, s, cb) => {
    const chars = saltText(s);
    if (!chars) throw unsupported("salt with characters outside its base64");
    const [pw, salt, prefix] = keyed(data, s, chars);
    const got = (err, h) => cb(err ?? undefined, err ? undefined : named(h, prefix));
    const thread = () => bc.hash(pw, salt, got);
    if (!pool.hash(pw, salt, got, thread)) thread();
  };
  // bcryptjs's safeStringCompare, on bytes: the hash computed (ASCII) and the one given (its c_str()).
  const same = (h, given) => {
    let diff = h.length ^ given.length;
    for (let i = 0; i < h.length; i++) diff |= h.charCodeAt(i) ^ (given[i] ?? 0);
    return diff === 0;
  };
  const genSalt = (minor, rounds, seed, which) => {
    if (typeof minor !== "string") throw new TypeError("First argument must be a string");
    if (!ArrayBuffer.isView(seed) || seed.length !== 16) throw new TypeError(which + " argument must be a 16 byte Buffer");
    // An int32_t, then bcrypt_gensalt's u_int8_t log_rounds, clamped.
    const r = (Number(rounds) | 0) & 0xff;
    return "$2" + minor[0] + "$" + String(r < 4 ? 4 : r > 31 ? 31 : r).padStart(2, "0") + "$" + bc.encodeBase64(Array.from(seed), 16);
  };
  return {
    gen_salt_sync(minor, rounds, seed) { args(3, arguments.length); return genSalt(minor, rounds, seed, "Third"); },
    gen_salt(minor, rounds, seed, cb) {
      args(4, arguments.length);
      const salt = genSalt(minor, rounds, seed, "Second");
      setImmediate(() => cb(undefined, salt));
    },
    encrypt_sync(data, salt) {
      args(2, arguments.length);
      const s = parse(salt);
      if (!s) throw new Error(INVALID_SALT);
      return encryptSync(data, s);
    },
    encrypt(data, salt, cb) {
      args(3, arguments.length);
      const s = parse(salt);
      if (!s) { setImmediate(() => cb(new Error(INVALID_SALT))); return; }
      encryptAsync(data, s, cb);
    },
    compare_sync(data, hash) {
      args(2, arguments.length);
      const s = parse(hash);
      // Characters outside the base64 (native hashes uninitialized bytes): the hash computed has none, so not the same.
      if (!s || !saltText(s)) return false;
      return same(encryptSync(data, s), cstr(hash));
    },
    compare(data, hash, cb) {
      args(3, arguments.length);
      const s = parse(hash);
      if (!s || !saltText(s)) { setImmediate(() => cb(undefined, false)); return; }
      const given = cstr(hash);
      encryptAsync(data, s, (err, h) => cb(err, err ? undefined : same(h, given)));
    },
    get_rounds(hash) {
      args(1, arguments.length);
      // bcrypt_get_rounds: "$", a version character, maybe a minor one, "$", then atoi (a u_int32_t).
      const b = cstr(hash);
      let i = 0, n = 0;
      if (b[i++] === 36 && b[i++] !== undefined) {
        if (b[i] !== undefined && b[i] !== 36) i++;
        if (b[i++] === 36) n = atoi(b, i) >>> 0;
      }
      if (!n) throw new Error("invalid hash provided");
      return n;
    },
  };
}

// argon2 0.40 and up: hash({ password, salt, secret, data, hashLength, m, t, p, version, type }) -> Promise<Buffer>, the
// raw hash (the package's JS makes the PHC string). @node-rs/argon2's hashRaw takes the same parameters, but no
// associated data: a hash with some (associatedData, rare) is HostUnsupported.
export function argon2Binding(ctx, rs) {
  const unsupported = (what) => fallback(ctx, "argon2's " + what);
  const { Buffer } = ctx.requireBuiltin("buffer");
  return {
    hash(o) {
      if (arguments.length !== 1) throw new TypeError("Hash: expected 1 argument");
      return (async () => {
        if (o.data?.length) throw unsupported("associated data (@node-rs/argon2 has none)");
        // argon2_ctx's errors where @node-rs/argon2's are its own; a version other than 0x10 and 0x13, which the
        // reference code takes (into its first hash, filling blocks as 0x13's), is not @node-rs/argon2's.
        const type = Number(o.type), version = Number(o.version);
        if (Number(o.hashLength) === 0) throw new Error("Output pointer is NULL");
        if (type !== 0 && type !== 1 && type !== 2) throw new Error("There is no such version of Argon2");
        if (version !== 0x10 && version !== 0x13) throw unsupported("version " + version + " (@node-rs/argon2 has 0x10 and 0x13)");
        const raw = await rs.hashRaw(o.password, {
          salt: o.salt, secret: o.secret?.length ? o.secret : undefined, outputLen: Number(o.hashLength),
          memoryCost: Number(o.m), timeCost: Number(o.t), parallelism: Number(o.p),
          algorithm: type, version: version === 0x10 ? 0 : 1,
        });
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      })();
    },
  };
}
