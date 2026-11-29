// Linked with --pre-js (webpod): TB regions for the qemu-wasm TCG backend, used by
// instantiate_region() in tcg/wasm32.c (patches/0002-tb-regions.patch).
//
// qemu-wasm compiles every hot TB to its own wasm module with one function, and every TB-to-TB
// transition returns to tcg_qemu_tb_exec(), which looks up the next TB's module and calls it
// through the function table. A region merges the modules of a hot TB and of the TBs reachable
// from it through chained jumps (collected by wasm32.c) into one module with one function:
//
//   - member bodies are inlined into a br_table switch inside a loop, their returns become
//     branches out of the member;
//   - a chained goto_tb whose target is a member branches to that member directly;
//   - other exits (exit_tb, goto_ptr, goto_tb out of the region, and in the fiber build a helper
//     that unwinds for a coroutine switch) go back to the dispatcher, which continues with the
//     next TB if it is a member still registered for this region and returns to
//     tcg_qemu_tb_exec() otherwise.
//
// Members share the module's globals (TCG registers, block_ptr): only one TB runs at a time and
// registers are dead between TBs. A member resumed after an unwind is entered again through the
// dispatcher with ctx.do_init == 0, like a single-TB module.
//
// FLAG_REG_LOCALS (builds without Asyncify, where a TB never returns half-way to be resumed): the
// TCG registers R0-R13 become locals of the region function, so the engine can keep them in
// machine registers instead of loading and storing module globals. TCG syncs its globals to env
// before every goto_tb / exit_tb, so the registers are dead when a TB starts; each member entry
// zeroes them to tell the engine so (otherwise they are live around the dispatch loop: a TB's later
// blocks look reachable before its first one writes them). Helpers cannot reach a function's
// locals, so R2-R13 keep their values across calls as the backend requires.
//
// One function per region also keeps Firefox's lazy tiering from leaving many small per-TB
// functions in the baseline tier, and regions stay below MAX_BYTES so that JavaScriptCore
// still optimizes them (its optimizing tiers skip functions above about 85 KB).
//
// TB modules (tcg/tcg.c mod_header_*, tcg/wasm32/tcg-target.c.inc of ktock/qemu-wasm 0ef7b4e2):
// imports env.buffer (memory) and helper.<n> (functions), one function (param i32 ctx)
// (result i32) with locals 2 x i32 and 5 x i64, mutable i64 globals (0-15: TCG R0-R15, R14 is env
// and R15 the call stack; 16: block_ptr), export "start". The TB code buffer holds, after an i32:
// export vector size + export vector (per core: instance_info pointer), counter vector size +
// counter vector, TCI code size + code, wasm size + module, import vector size + import vector
// (function table index of each helper.<n>).
//
// SPDX-License-Identifier: GPL-2.0-or-later
Module.webpodTbRegions = (() => {
  const MAX_BYTES = 60000;
  const FLAG_DIRECT = 2;
  const FLAG_REG_LOCALS = 4;
  // TCG R0-R13: globals 0-13 of a TB module (R14 env and R15 the call stack stay globals)
  const REGS = 14;
  // tcg_wasm_out_goto_tb() after its i32.const <&tb->jmp_target_addr[n]>: load the slot into
  // local 2, if non-zero (chained): self-loop check, ctx.tb_ptr = target, ctx.do_init = 1, then
  // GOTO_TB_TAIL: i32.const 0, return, end.
  const GOTO_TB = [0x28, 0x00, 0x00, 0x21, 0x02, 0x20, 0x02, 0x41, 0x00, 0x47, 0x04, 0x40,
    0x20, 0x02, 0x20, 0x00, 0x28, 0x00, 0x08, 0x46, 0x04, 0x40, 0x42, 0x00, 0x24, 0x10, 0x0c, 0x03,
    0x0b, 0x20, 0x00, 0x20, 0x02, 0x36, 0x00, 0x08, 0x20, 0x00, 0x41, 0x01, 0x36, 0x00, 0x10];
  const GOTO_TB_TAIL = [0x41, 0x00, 0x0f, 0x0b];
  // struct wasmContext (tcg/wasm32.h)
  const TB_PTR_OFF = 8;
  const UNWINDING_OFF = 28;

  const leb = (out, v) => {
    v >>>= 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
  };
  const sleb = (out, v) => {
    v |= 0;
    for (;;) {
      const b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) {
        out.push(b);
        return;
      }
      out.push(b | 0x80);
    }
  };
  const reader = (b, p) => ({
    p,
    u() {
      let r = 0;
      let s = 0;
      let x;
      do {
        x = b[this.p++];
        r += (x & 0x7f) * 2 ** s;
        s += 7;
      } while (x & 0x80);
      return r;
    },
    s32() {
      let r = 0;
      let s = 0;
      let x;
      do {
        x = b[this.p++];
        r |= (x & 0x7f) << s;
        s += 7;
      } while (x & 0x80);
      if (s < 32 && (x & 0x40)) r |= -1 << s;
      return r;
    },
    skip() {
      while (b[this.p++] & 0x80);
    },
    vec() {
      const n = this.u();
      this.p += n;
    },
  });

  // module bytes and helper table indices of the TB whose code starts at tb
  const readTb = (dv, tb) => {
    let p = tb + 4;
    const field = () => {
      const size = dv.getInt32(p, true);
      const at = p + 4;
      p = at + size;
      return [at, size];
    };
    field(); // export vector
    field(); // counter vector
    field(); // TCI code
    const [wasm, wasmSize] = field();
    const [imports, importsSize] = field();
    const helpers = [];
    for (let i = 0; i < importsSize / 4; i++) helpers.push(dv.getInt32(imports + i * 4, true));
    return { bytes: new Uint8Array(dv.buffer, wasm, wasmSize).slice(), helpers };
  };

  // the sections of a TB module that the merge needs, or null if it is not shaped as expected
  const parse = (b) => {
    const r = reader(b, 8);
    const m = { types: [], funcImports: [], mem: null, globals: null, ftype: -1, body: null };
    while (r.p < b.length) {
      const id = b[r.p++];
      const len = r.u();
      const end = r.p + len;
      if (id === 1) {
        for (let n = r.u(); n > 0; n--) {
          const st = r.p;
          r.p++;
          r.vec();
          r.vec();
          m.types.push(Array.from(b.subarray(st, r.p)));
        }
      } else if (id === 2) {
        for (let n = r.u(); n > 0; n--) {
          r.vec();
          const nl = r.u();
          const name = String.fromCharCode(...b.subarray(r.p, r.p + nl));
          r.p += nl;
          const kind = b[r.p++];
          if (kind === 0) {
            m.funcImports.push({ name, type: r.u() });
          } else if (kind === 2) {
            const st = r.p;
            const fl = b[r.p++];
            r.u();
            if (fl & 1) r.u();
            m.mem = Array.from(b.subarray(st, r.p));
          } else {
            return null;
          }
        }
      } else if (id === 3) {
        if (r.u() !== 1) return null;
        m.ftype = r.u();
      } else if (id === 6) {
        m.globals = Array.from(b.subarray(r.p, end));
      } else if (id === 10) {
        if (r.u() !== 1) return null;
        const size = r.u();
        m.body = b.subarray(r.p, r.p + size);
      }
      r.p = end;
    }
    return m.body && m.mem && m.globals && m.ftype >= 0 ? m : null;
  };

  const localsOf = (body) => {
    const r = reader(body, 0);
    const groups = [];
    let total = 0;
    for (let n = r.u(); n > 0; n--) {
      const c = r.u();
      groups.push([c, body[r.p++]]);
      total += c;
    }
    return { groups, total, key: JSON.stringify(groups), end: r.p };
  };

  // The instructions of a TB function body, to be placed in a block (result i32): returns become
  // branches to that block, call targets are remapped (mapCall returns -1 for a call that cannot
  // be remapped). jmp(slot, depth) returns the code to run at a chained goto_tb before it leaves
  // the member, or null. regBase >= 0 turns globals 0-13 into locals regBase + n. Returns null on
  // anything unexpected.
  const rewrite = (body, mapCall, jmp, regBase) => {
    const b = body;
    const r = reader(b, localsOf(b).end);
    const out = [];
    const copy = (from) => {
      for (let i = from; i < r.p; i++) out.push(b[i]);
    };
    const at = (q, pat) => pat.every((x, i) => b[q + i] === x);
    let depth = 0;
    while (r.p < b.length) {
      const st = r.p;
      const o = b[r.p++];
      if (o === 0x41) {
        const slot = r.s32() >>> 0;
        const q = r.p;
        if (jmp && at(q, GOTO_TB) && at(q + GOTO_TB.length, GOTO_TB_TAIL)) {
          r.p = q + GOTO_TB.length;
          copy(st);
          const ins = jmp(slot, depth);
          if (ins) for (const x of ins) out.push(x);
          out.push(0x41, 0x00, 0x0c);
          leb(out, depth + 1);
          out.push(0x0b);
          r.p += GOTO_TB_TAIL.length;
        } else {
          copy(st);
        }
        continue;
      }
      if (o === 0x10) {
        const f = mapCall(r.u());
        if (f < 0) return null;
        out.push(0x10);
        leb(out, f);
        continue;
      }
      if (o === 0x0f) {
        out.push(0x0c);
        leb(out, depth);
        continue;
      }
      if ((o === 0x23 || o === 0x24) && regBase >= 0) {
        const g = r.u();
        if (g < REGS) {
          out.push(o === 0x23 ? 0x20 : 0x21);
          leb(out, regBase + g);
        } else {
          out.push(o);
          leb(out, g);
        }
        continue;
      }
      if (o === 0x0b) {
        depth--;
      } else if (o === 0x02 || o === 0x03 || o === 0x04) {
        depth++;
        const bt = b[r.p];
        if (bt === 0x40 || (bt >= 0x6f && bt <= 0x7f)) r.p++;
        else r.skip();
      } else if (o === 0x0c || o === 0x0d || (o >= 0x20 && o <= 0x26) || o === 0xd0 || o === 0xd2) {
        r.skip();
      } else if (o === 0x0e) {
        for (let n = r.u(); n >= 0; n--) r.skip();
      } else if (o === 0x11 || o === 0x13) {
        r.skip();
        r.skip();
      } else if (o === 0x12 || o === 0xfd || (o > 0xc4 && o < 0xd0) || (o >= 0x06 && o <= 0x0a) ||
        o === 0x18 || o === 0x19 || o === 0x1f) {
        return null;
      } else if (o === 0x1c) {
        r.vec();
      } else if (o >= 0x28 && o <= 0x3e) {
        r.skip();
        r.skip();
      } else if (o === 0x3f || o === 0x40) {
        r.p++;
      } else if (o === 0x42) {
        r.skip();
      } else if (o === 0x43) {
        r.p += 4;
      } else if (o === 0x44) {
        r.p += 8;
      } else if (o === 0xfc) {
        const sub = r.u();
        if (sub === 8) {
          r.skip();
          r.p++;
        } else if (sub === 9 || sub === 13 || (sub >= 15 && sub <= 17)) {
          r.skip();
        } else if (sub === 10) {
          r.p += 2;
        } else if (sub === 11) {
          r.p++;
        } else if (sub === 12 || sub === 14) {
          r.skip();
          r.skip();
        }
      } else if (o === 0xfe) {
        if (r.u() === 3) r.p++;
        else {
          r.skip();
          r.skip();
        }
      }
      copy(st);
    }
    return depth === -1 ? out : null;
  };

  // Merge the TBs whose code starts at tbs[0..] (tbs[0] is the hot TB, the others are reachable
  // from it) into one module exporting "start". exportOff: offset of this core's export slot in
  // a TB code buffer; regionId: value of instance_info.region for the members of this region.
  // Returns { bytes, helperTable, kept, gotoSites, directSites } (members kept: tbs[0..kept)),
  // or null if not even tbs[0] can be used.
  const merge = (dv, tbs, exportOff, regionId, flags) => {
    const direct = (flags & FLAG_DIRECT) !== 0;
    const regLocals = (flags & FLAG_REG_LOCALS) !== 0;
    const mods = [];
    let key = null;
    for (const tb of tbs) {
      const t = readTb(dv, tb);
      const m = parse(t.bytes);
      if (!m) break;
      const lk = localsOf(m.body).key;
      if (key !== null && lk !== key) break;
      key = lk;
      m.helpers = t.helpers;
      mods.push(m);
    }
    if (mods.length === 0) return null;
    // types and helper imports: union over the members
    const typeKey = new Map();
    const types = [];
    const typeIdx = (t) => {
      const k = t.join(",");
      if (!typeKey.has(k)) {
        typeKey.set(k, types.length);
        types.push(t);
      }
      return typeKey.get(k);
    };
    const helperIdx = new Map();
    const helperTable = [];
    const helperType = [];
    let K = 0;
    for (const m of mods) {
      m.callMap = [];
      for (const imp of m.funcImports) {
        const tableIdx = m.helpers[parseInt(imp.name, 10)];
        if (tableIdx === undefined) break;
        if (!helperIdx.has(tableIdx)) {
          helperIdx.set(tableIdx, helperTable.length);
          helperTable.push(tableIdx);
          helperType.push(typeIdx(m.types[imp.type]));
        }
        m.callMap.push(helperIdx.get(tableIdx));
      }
      if (m.callMap.length !== m.funcImports.length) break;
      m.newType = typeIdx(m.types[m.ftype]);
      K++;
    }
    const mapCall = (m) => (f) => (f < m.callMap.length ? m.callMap[f] : -1);
    // members that fit
    let bytes = 0;
    for (let k = 0; k < K; k++) {
      const nb = rewrite(mods[k].body, mapCall(mods[k]), null, -1);
      if (!nb || (k > 0 && bytes + nb.length > MAX_BYTES)) {
        K = k;
        break;
      }
      bytes += nb.length;
    }
    if (K === 0) return null;
    const bl = localsOf(mods[0].body);
    const RES = 1 + bl.total;
    const TBL = RES + 1;
    const TRUST = RES + 2;
    const INFO = RES + 3;
    const REG = RES + 4;
    let gotoSites = 0;
    let directSites = 0;
    const bodies = [];
    for (let k = 0; k < K; k++) {
      // At a chained goto_tb of member k (body depth d) whose target is member t:
      //   t > k:  if (target == tbs[t]) br $m(t)          (falls into member t)
      //   t <= k: if (target == tbs[t]) { TBL = target; TRUST = 1; br $loop }
      // br depths from inside the goto_tb's if and ours (+ 2), the member block (+ 1), then the
      // blocks of the later members $m(k+1) .. $m(K-1), $exit, $next, $loop.
      const jmp = (slot, d) => {
        gotoSites++;
        const v = dv.getUint32(slot, true);
        const t = tbs.indexOf(v);
        if (v === 0 || t < 0 || t >= K) return null;
        directSites++;
        const o = [0x20, 0x02, 0x41];
        sleb(o, v);
        o.push(0x46, 0x04, 0x40);
        if (t > k) {
          o.push(0x0c);
          leb(o, d + 3 + (t - k - 1));
        } else {
          o.push(0x20, 0x02, 0x21);
          leb(o, TBL);
          o.push(0x41, 0x01, 0x21);
          leb(o, TRUST);
          o.push(0x0c);
          leb(o, d + 3 + (K - k - 1) + 2);
        }
        o.push(0x0b);
        return o;
      };
      bodies.push(rewrite(mods[k].body, mapCall(mods[k]), direct ? jmp : null, regLocals ? REG : -1));
    }
    // The function:
    //   locals: as a TB, then RES TBL TRUST INFO (i32), then R0-R13 (i64, regLocals)
    //   TBL = ctx.tb_ptr; TRUST = 1 (tcg_qemu_tb_exec found this module for it)
    //   loop $loop
    //     block $next
    //       block $exit
    //         block $m(K-1) .. block $m0
    //           for each member k: if (TBL == tbs[k]) {
    //               if (!TRUST && !(registered for this region)) br $exit
    //               br $m(k) }
    //           br $exit
    //         end $m0: [R0-R13 = 0], RES = member 0, br $next
    //         ..
    //         end $m(K-1): RES = member K-1, br $next
    //       end $exit: return RES
    //     end $next: if ctx.unwinding: return RES
    //                if !(TBL = ctx.tb_ptr): return RES
    //                TRUST = 0, br $loop
    // A member is registered for this region if its export slot points to an instance_info whose
    // tb is the member and whose region is regionId: another module may have replaced it.
    const d = [];
    leb(d, bl.groups.length + 1 + (regLocals ? 1 : 0));
    for (const [c, t] of bl.groups) {
      leb(d, c);
      d.push(t);
    }
    d.push(4, 0x7f);
    if (regLocals) d.push(REGS, 0x7e);
    d.push(0x20, 0, 0x28, 2, TB_PTR_OFF, 0x21);
    leb(d, TBL);
    d.push(0x41, 1, 0x21);
    leb(d, TRUST);
    d.push(0x03, 0x40, 0x02, 0x40, 0x02, 0x40);
    for (let k = 0; k < K; k++) d.push(0x02, 0x40);
    for (let k = 0; k < K; k++) {
      d.push(0x20);
      leb(d, TBL);
      d.push(0x41);
      sleb(d, tbs[k]);
      d.push(0x46, 0x04, 0x40);
      // inside if (TBL == tbs[k]) and if (!TRUST): $exit is K + 2 out
      d.push(0x20);
      leb(d, TRUST);
      d.push(0x45, 0x04, 0x40, 0x20);
      leb(d, TBL);
      d.push(0x28, 2);
      leb(d, exportOff);
      d.push(0x22);
      leb(d, INFO);
      d.push(0x45, 0x0d);
      leb(d, K + 2);
      d.push(0x20);
      leb(d, INFO);
      d.push(0x28, 2, 0, 0x20);
      leb(d, TBL);
      d.push(0x47, 0x0d);
      leb(d, K + 2);
      d.push(0x20);
      leb(d, INFO);
      d.push(0x28, 2, 8, 0x41);
      sleb(d, regionId);
      d.push(0x47, 0x0d);
      leb(d, K + 2);
      d.push(0x0b, 0x0c);
      leb(d, k + 1);
      d.push(0x0b);
    }
    d.push(0x0c);
    leb(d, K);
    for (let k = 0; k < K; k++) {
      d.push(0x0b);
      if (regLocals) {
        for (let g = 0; g < REGS; g++) {
          d.push(0x42, 0x00, 0x21);
          leb(d, REG + g);
        }
      }
      d.push(0x02, 0x7f);
      for (const x of bodies[k]) d.push(x);
      d.push(0x21);
      leb(d, RES);
      d.push(0x0c);
      leb(d, K - k);
    }
    d.push(0x0b, 0x20);
    leb(d, RES);
    d.push(0x0f, 0x0b);
    d.push(0x20, 0, 0x28, 2, UNWINDING_OFF, 0x41, 1, 0x46, 0x04, 0x40, 0x20);
    leb(d, RES);
    d.push(0x0f, 0x0b);
    d.push(0x20, 0, 0x28, 2, TB_PTR_OFF, 0x22);
    leb(d, TBL);
    d.push(0x45, 0x04, 0x40, 0x20);
    leb(d, RES);
    d.push(0x0f, 0x0b);
    d.push(0x41, 0, 0x21);
    leb(d, TRUST);
    d.push(0x0c, 0, 0x0b, 0x20);
    leb(d, RES);
    d.push(0x0b);
    // the module
    const out = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    const section = (id, body) => {
      out.push(id);
      leb(out, body.length);
      for (const x of body) out.push(x);
    };
    const name = (o, s) => {
      leb(o, s.length);
      for (let i = 0; i < s.length; i++) o.push(s.charCodeAt(i));
    };
    let s = [];
    leb(s, types.length);
    for (const t of types) for (const x of t) s.push(x);
    section(1, s);
    s = [];
    leb(s, 1 + helperTable.length);
    name(s, "env");
    name(s, "buffer");
    s.push(0x02, ...mods[0].mem);
    helperTable.forEach((t, i) => {
      name(s, "helper");
      name(s, "h" + t);
      s.push(0x00);
      leb(s, helperType[i]);
    });
    section(2, s);
    s = [1];
    leb(s, mods[0].newType);
    section(3, s);
    section(6, mods[0].globals);
    s = [1];
    name(s, "start");
    s.push(0x00);
    leb(s, helperTable.length);
    section(7, s);
    s = [1];
    leb(s, d.length);
    for (const x of d) s.push(x);
    section(10, s);
    return { bytes: new Uint8Array(out), helperTable, kept: K, gotoSites, directSites };
  };

  return { merge };
})();
