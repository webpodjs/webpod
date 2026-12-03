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
// A merge writes its bytes into buffers it keeps from one merge to the next, reads the TBs in place, and allocates
// little else. JavaScriptCore counts the engine's shared wasm memory in the heap size of every engine thread,
// so a vCPU thread collects only after gigabytes of allocation; the byte arrays the merge used to build, several
// hundred KB per region, stayed as garbage: about 0.24 MB per instantiation, 0.8 GB over three npm installs.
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
  // runs of the region function's code (merge)
  const LOAD_TB_PTR = [0x20, 0, 0x28, 2, TB_PTR_OFF];
  const IF_EQ = [0x46, 0x04, 0x40];
  const IF_NOT = [0x45, 0x04, 0x40, 0x20];
  const LOAD_TB = [0x28, 2, 0, 0x20];
  const LOAD_REGION = [0x28, 2, 8, 0x41];
  const IF_UNWINDING = [0x20, 0, 0x28, 2, UNWINDING_OFF, 0x41, 1, 0x46, 0x04, 0x40, 0x20];
  const BR_LOOP = [0x0c, 0, 0x0b, 0x20];
  const MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // A byte buffer that grows and is reused by every merge (allocated on first use: only vCPU threads merge).
  class Buf {
    constructor() {
      this.a = new Uint8Array(0);
      this.n = 0;
    }
    room(k) {
      if (this.n + k <= this.a.length) return;
      let size = Math.max(this.a.length * 2, 1 << 16);
      while (size < this.n + k) size *= 2;
      const a = new Uint8Array(size);
      a.set(this.a.subarray(0, this.n));
      this.a = a;
    }
    byte(x) {
      if (this.n === this.a.length) this.room(1);
      this.a[this.n++] = x;
    }
    // bytes [from, to) of src
    copy(src, from, to) {
      this.room(to - from);
      const a = this.a;
      let n = this.n;
      for (let i = from; i < to; i++) a[n++] = src[i];
      this.n = n;
    }
    list(xs) {
      this.room(xs.length);
      for (let i = 0; i < xs.length; i++) this.a[this.n++] = xs[i];
    }
    leb(v) {
      v >>>= 0;
      do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v) b |= 0x80;
        this.byte(b);
      } while (v);
    }
    sleb(v) {
      v |= 0;
      for (;;) {
        const b = v & 0x7f;
        v >>= 7;
        if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) {
          this.byte(b);
          return;
        }
        this.byte(b | 0x80);
      }
    }
  }
  const lebSize = (v) => {
    let n = 1;
    for (v >>>= 0; v >= 0x80; v >>>= 7) n++;
    return n;
  };
  // sizes of the members' rewrites, the members' final bodies one after the other, the function, the module
  const scratch = new Buf();
  const bodies = new Buf();
  const fn = new Buf();
  const out = new Buf();

  // The reader: bytes rb from position rp. One at a time (parse, localsEnd and rewrite do not nest).
  let rb = null;
  let rp = 0;
  const u = () => {
    let r = 0;
    let s = 0;
    let x;
    do {
      x = rb[rp++];
      r += (x & 0x7f) * 2 ** s;
      s += 7;
    } while (x & 0x80);
    return r;
  };
  const s32 = () => {
    let r = 0;
    let s = 0;
    let x;
    do {
      x = rb[rp++];
      r |= (x & 0x7f) << s;
      s += 7;
    } while (x & 0x80);
    if (s < 32 && (x & 0x40)) r |= -1 << s;
    return r;
  };
  const skip = () => {
    while (rb[rp++] & 0x80);
  };
  const vec = () => {
    const n = u();
    rp += n;
  };
  const same = (b, p, q, len) => {
    for (let i = 0; i < len; i++) if (b[p + i] !== b[q + i]) return false;
    return true;
  };
  const at = (b, q, pat) => {
    for (let i = 0; i < pat.length; i++) if (b[q + i] !== pat[i]) return false;
    return true;
  };

  // A TB module's bytes: [wasm, wasm + size) of mem, its helpers' table indices, for the TB whose code starts at tb.
  const readTb = (dv, mem, tb) => {
    let p = tb + 4;
    const field = () => {
      const size = dv.getInt32(p, true);
      const at = p + 4;
      p = at + size;
      return at;
    };
    field(); // export vector
    field(); // counter vector
    field(); // TCI code
    const wasm = field();
    const wasmSize = dv.getInt32(wasm - 4, true);
    const imports = field();
    const importsSize = dv.getInt32(imports - 4, true);
    const helpers = [];
    for (let i = 0; i < importsSize / 4; i++) helpers.push(dv.getInt32(imports + i * 4, true));
    return { wasm, end: wasm + wasmSize, helpers };
  };

  // The sections of the TB module at [p, end) of b that the merge needs, as positions in b, or null if it is not
  // shaped as expected: types [start, end) pairs, function imports (helper number, type), the memory import's
  // limits, the global section's contents, the function's type and body.
  const parse = (b, p, end) => {
    rb = b;
    rp = p + 8;
    const m = { types: [], imports: [], mem: -1, memEnd: -1, globals: -1, globalsEnd: -1, ftype: -1, body: -1, bodyEnd: -1 };
    while (rp < end) {
      const id = b[rp++];
      const len = u();
      const send = rp + len;
      if (id === 1) {
        for (let n = u(); n > 0; n--) {
          const st = rp;
          rp++;
          vec();
          vec();
          m.types.push(st, rp);
        }
      } else if (id === 2) {
        for (let n = u(); n > 0; n--) {
          vec();
          const nl = u();
          // the helper's number, as parseInt(name, 10) (the names tcg/wasm32 gives are decimal)
          let num = nl > 0 ? 0 : NaN;
          for (let i = 0; i < nl; i++) {
            const c = b[rp + i];
            if (c < 0x30 || c > 0x39) {
              num = parseInt(String.fromCharCode(...b.subarray(rp, rp + nl)), 10);
              break;
            }
            num = num * 10 + (c - 0x30);
          }
          rp += nl;
          const kind = b[rp++];
          if (kind === 0) {
            m.imports.push(num, u());
          } else if (kind === 2) {
            m.mem = rp;
            const fl = b[rp++];
            u();
            if (fl & 1) u();
            m.memEnd = rp;
          } else {
            return null;
          }
        }
      } else if (id === 3) {
        if (u() !== 1) return null;
        m.ftype = u();
      } else if (id === 6) {
        m.globals = rp;
        m.globalsEnd = send;
      } else if (id === 10) {
        if (u() !== 1) return null;
        const size = u();
        m.body = rp;
        m.bodyEnd = rp + size;
      }
      rp = send;
    }
    return m.body >= 0 && m.mem >= 0 && m.globals >= 0 && m.ftype >= 0 ? m : null;
  };

  // The end of a function body's local declarations, and into decl (if given) its groups as count, type pairs.
  const localsEnd = (b, p, decl) => {
    rb = b;
    rp = p;
    for (let n = u(); n > 0; n--) {
      const c = u();
      const t = b[rp++];
      if (decl) decl.push(c, t);
    }
    return rp;
  };

  // The instructions of a TB function body [p, end) of b, written to w to be placed in a block (result i32):
  // returns become branches to that block, call targets are remapped (callMap[f], or no rewrite for a call that
  // cannot be remapped). jmp(slot, depth), if given, writes to w the code to run at a chained goto_tb before it
  // leaves the member. regBase >= 0 turns globals 0-13 into locals regBase + n. Returns false on anything
  // unexpected (w then holds part of it).
  const rewrite = (w, b, p, end, callMap, jmp, regBase) => {
    rp = localsEnd(b, p, null);
    rb = b;
    let depth = 0;
    while (rp < end) {
      const st = rp;
      const o = b[rp++];
      if (o === 0x41) {
        const slot = s32() >>> 0;
        const q = rp;
        if (jmp && at(b, q, GOTO_TB) && at(b, q + GOTO_TB.length, GOTO_TB_TAIL)) {
          rp = q + GOTO_TB.length;
          w.copy(b, st, rp);
          jmp(w, slot, depth);
          w.byte(0x41);
          w.byte(0x00);
          w.byte(0x0c);
          w.leb(depth + 1);
          w.byte(0x0b);
          rp += GOTO_TB_TAIL.length;
        } else {
          w.copy(b, st, rp);
        }
        continue;
      }
      if (o === 0x10) {
        const f = u();
        if (f >= callMap.length) return false;
        w.byte(0x10);
        w.leb(callMap[f]);
        continue;
      }
      if (o === 0x0f) {
        w.byte(0x0c);
        w.leb(depth);
        continue;
      }
      if ((o === 0x23 || o === 0x24) && regBase >= 0) {
        const g = u();
        if (g < REGS) {
          w.byte(o === 0x23 ? 0x20 : 0x21);
          w.leb(regBase + g);
        } else {
          w.byte(o);
          w.leb(g);
        }
        continue;
      }
      if (o === 0x0b) {
        depth--;
      } else if (o === 0x02 || o === 0x03 || o === 0x04) {
        depth++;
        const bt = b[rp];
        if (bt === 0x40 || (bt >= 0x6f && bt <= 0x7f)) rp++;
        else skip();
      } else if (o === 0x0c || o === 0x0d || (o >= 0x20 && o <= 0x26) || o === 0xd0 || o === 0xd2) {
        skip();
      } else if (o === 0x0e) {
        for (let n = u(); n >= 0; n--) skip();
      } else if (o === 0x11 || o === 0x13) {
        skip();
        skip();
      } else if (o === 0x12 || o === 0xfd || (o > 0xc4 && o < 0xd0) || (o >= 0x06 && o <= 0x0a) ||
        o === 0x18 || o === 0x19 || o === 0x1f) {
        return false;
      } else if (o === 0x1c) {
        vec();
      } else if (o >= 0x28 && o <= 0x3e) {
        skip();
        skip();
      } else if (o === 0x3f || o === 0x40) {
        rp++;
      } else if (o === 0x42) {
        skip();
      } else if (o === 0x43) {
        rp += 4;
      } else if (o === 0x44) {
        rp += 8;
      } else if (o === 0xfc) {
        const sub = u();
        if (sub === 8) {
          skip();
          rp++;
        } else if (sub === 9 || sub === 13 || (sub >= 15 && sub <= 17)) {
          skip();
        } else if (sub === 10) {
          rp += 2;
        } else if (sub === 11) {
          rp++;
        } else if (sub === 12 || sub === 14) {
          skip();
          skip();
        }
      } else if (o === 0xfe) {
        if (u() === 3) rp++;
        else {
          skip();
          skip();
        }
      }
      w.copy(b, st, rp);
    }
    return depth === -1;
  };

  // Merge the TBs whose code starts at tbs[0..] (tbs[0] is the hot TB, the others are reachable
  // from it) into one module exporting "start". exportOff: offset of this core's export slot in
  // a TB code buffer; regionId: value of instance_info.region for the members of this region.
  // Returns { bytes, helperTable, kept, gotoSites, directSites } (members kept: tbs[0..kept); bytes
  // is valid until the next merge), or null if not even tbs[0] can be used.
  const merge = (dv, tbs, exportOff, regionId, flags) => {
    const direct = (flags & FLAG_DIRECT) !== 0;
    const regLocals = (flags & FLAG_REG_LOCALS) !== 0;
    const mem = new Uint8Array(dv.buffer);
    const mods = [];
    // the local declarations of the first member, which the others must have too
    const decl = [];
    for (let k = 0; k < tbs.length; k++) {
      const t = readTb(dv, mem, tbs[k]);
      const m = parse(mem, t.wasm, t.end);
      if (!m) break;
      if (k === 0) {
        localsEnd(mem, m.body, decl);
      } else {
        const d2 = [];
        localsEnd(mem, m.body, d2);
        let eq = d2.length === decl.length;
        for (let i = 0; eq && i < decl.length; i++) eq = d2[i] === decl[i];
        if (!eq) break;
      }
      m.helpers = t.helpers;
      mods.push(m);
    }
    if (mods.length === 0) return null;
    // types and helper imports: union over the members. types: [start, end) pairs in mem
    const types = [];
    const typeIdx = (m, ti) => {
      if (!(ti < m.types.length / 2)) throw new Error("TB module: no type " + ti);
      const s = m.types[2 * ti];
      const e = m.types[2 * ti + 1];
      for (let i = 0; i < types.length; i += 2) {
        if (types[i + 1] - types[i] === e - s && same(mem, types[i], s, e - s)) return i / 2;
      }
      types.push(s, e);
      return types.length / 2 - 1;
    };
    const helperIdx = new Map();
    const helperTable = [];
    const helperType = [];
    let K = 0;
    for (const m of mods) {
      m.callMap = [];
      for (let i = 0; i < m.imports.length; i += 2) {
        const tableIdx = m.helpers[m.imports[i]];
        if (tableIdx === undefined) break;
        if (!helperIdx.has(tableIdx)) {
          helperIdx.set(tableIdx, helperTable.length);
          helperTable.push(tableIdx);
          helperType.push(typeIdx(m, m.imports[i + 1]));
        }
        m.callMap.push(helperIdx.get(tableIdx));
      }
      if (m.callMap.length !== m.imports.length / 2) break;
      m.newType = typeIdx(m, m.ftype);
      K++;
    }
    // members that fit
    let bytes = 0;
    for (let k = 0; k < K; k++) {
      const m = mods[k];
      scratch.n = 0;
      const ok = rewrite(scratch, mem, m.body, m.bodyEnd, m.callMap, null, -1);
      if (!ok || (k > 0 && bytes + scratch.n > MAX_BYTES)) {
        K = k;
        break;
      }
      bytes += scratch.n;
    }
    if (K === 0) return null;
    let total = 0;
    for (let i = 0; i < decl.length; i += 2) total += decl[i];
    const RES = 1 + total;
    const TBL = RES + 1;
    const TRUST = RES + 2;
    const INFO = RES + 3;
    const REG = RES + 4;
    let gotoSites = 0;
    let directSites = 0;
    // the members' bodies, member k at bodies [at[k], at[k + 1])
    const at = [0];
    bodies.n = 0;
    for (let k = 0; k < K; k++) {
      // At a chained goto_tb of member k (body depth d) whose target is member t:
      //   t > k:  if (target == tbs[t]) br $m(t)          (falls into member t)
      //   t <= k: if (target == tbs[t]) { TBL = target; TRUST = 1; br $loop }
      // br depths from inside the goto_tb's if and ours (+ 2), the member block (+ 1), then the
      // blocks of the later members $m(k+1) .. $m(K-1), $exit, $next, $loop.
      const jmp = (w, slot, d) => {
        gotoSites++;
        const v = dv.getUint32(slot, true);
        const t = tbs.indexOf(v);
        if (v === 0 || t < 0 || t >= K) return;
        directSites++;
        w.byte(0x20);
        w.byte(0x02);
        w.byte(0x41);
        w.sleb(v);
        w.byte(0x46);
        w.byte(0x04);
        w.byte(0x40);
        if (t > k) {
          w.byte(0x0c);
          w.leb(d + 3 + (t - k - 1));
        } else {
          w.byte(0x20);
          w.byte(0x02);
          w.byte(0x21);
          w.leb(TBL);
          w.byte(0x41);
          w.byte(0x01);
          w.byte(0x21);
          w.leb(TRUST);
          w.byte(0x0c);
          w.leb(d + 3 + (K - k - 1) + 2);
        }
        w.byte(0x0b);
      };
      rewrite(bodies, mem, mods[k].body, mods[k].bodyEnd, mods[k].callMap, direct ? jmp : null, regLocals ? REG : -1);
      at.push(bodies.n);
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
    const d = fn;
    d.n = 0;
    d.leb(decl.length / 2 + 1 + (regLocals ? 1 : 0));
    for (let i = 0; i < decl.length; i += 2) {
      d.leb(decl[i]);
      d.byte(decl[i + 1]);
    }
    d.byte(4);
    d.byte(0x7f);
    if (regLocals) {
      d.byte(REGS);
      d.byte(0x7e);
    }
    d.list(LOAD_TB_PTR);
    d.byte(0x21);
    d.leb(TBL);
    d.byte(0x41);
    d.byte(1);
    d.byte(0x21);
    d.leb(TRUST);
    d.byte(0x03);
    d.byte(0x40);
    d.byte(0x02);
    d.byte(0x40);
    d.byte(0x02);
    d.byte(0x40);
    for (let k = 0; k < K; k++) {
      d.byte(0x02);
      d.byte(0x40);
    }
    for (let k = 0; k < K; k++) {
      d.byte(0x20);
      d.leb(TBL);
      d.byte(0x41);
      d.sleb(tbs[k]);
      d.list(IF_EQ);
      // inside if (TBL == tbs[k]) and if (!TRUST): $exit is K + 2 out
      d.byte(0x20);
      d.leb(TRUST);
      d.list(IF_NOT);
      d.leb(TBL);
      d.byte(0x28);
      d.byte(2);
      d.leb(exportOff);
      d.byte(0x22);
      d.leb(INFO);
      d.byte(0x45);
      d.byte(0x0d);
      d.leb(K + 2);
      d.byte(0x20);
      d.leb(INFO);
      d.list(LOAD_TB);
      d.leb(TBL);
      d.byte(0x47);
      d.byte(0x0d);
      d.leb(K + 2);
      d.byte(0x20);
      d.leb(INFO);
      d.list(LOAD_REGION);
      d.sleb(regionId);
      d.byte(0x47);
      d.byte(0x0d);
      d.leb(K + 2);
      d.byte(0x0b);
      d.byte(0x0c);
      d.leb(k + 1);
      d.byte(0x0b);
    }
    d.byte(0x0c);
    d.leb(K);
    for (let k = 0; k < K; k++) {
      d.byte(0x0b);
      if (regLocals) {
        for (let g = 0; g < REGS; g++) {
          d.byte(0x42);
          d.byte(0x00);
          d.byte(0x21);
          d.leb(REG + g);
        }
      }
      d.byte(0x02);
      d.byte(0x7f);
      d.copy(bodies.a, at[k], at[k + 1]);
      d.byte(0x21);
      d.leb(RES);
      d.byte(0x0c);
      d.leb(K - k);
    }
    d.byte(0x0b);
    d.byte(0x20);
    d.leb(RES);
    d.byte(0x0f);
    d.byte(0x0b);
    d.list(IF_UNWINDING);
    d.leb(RES);
    d.byte(0x0f);
    d.byte(0x0b);
    d.list(LOAD_TB_PTR);
    d.byte(0x22);
    d.leb(TBL);
    d.list(IF_NOT);
    d.leb(RES);
    d.byte(0x0f);
    d.byte(0x0b);
    d.byte(0x41);
    d.byte(0);
    d.byte(0x21);
    d.leb(TRUST);
    d.list(BR_LOOP);
    d.leb(RES);
    d.byte(0x0b);
    // the module: each section's contents go to scratch first, for their size
    const o = out;
    o.n = 0;
    o.list(MAGIC);
    const section = (id) => {
      o.byte(id);
      o.leb(scratch.n);
      o.copy(scratch.a, 0, scratch.n);
      scratch.n = 0;
    };
    const name = (w, s) => {
      w.leb(s.length);
      for (let i = 0; i < s.length; i++) w.byte(s.charCodeAt(i));
    };
    const s = scratch;
    s.n = 0;
    s.leb(types.length / 2);
    for (let i = 0; i < types.length; i += 2) s.copy(mem, types[i], types[i + 1]);
    section(1);
    s.leb(1 + helperTable.length);
    name(s, "env");
    name(s, "buffer");
    s.byte(0x02);
    s.copy(mem, mods[0].mem, mods[0].memEnd);
    for (let i = 0; i < helperTable.length; i++) {
      name(s, "helper");
      name(s, "h" + helperTable[i]);
      s.byte(0x00);
      s.leb(helperType[i]);
    }
    section(2);
    s.byte(1);
    s.leb(mods[0].newType);
    section(3);
    s.copy(mem, mods[0].globals, mods[0].globalsEnd);
    section(6);
    s.byte(1);
    name(s, "start");
    s.byte(0x00);
    s.leb(helperTable.length);
    section(7);
    // the code section, without a copy of the function through scratch
    o.byte(10);
    o.leb(1 + lebSize(d.n) + d.n);
    o.byte(1);
    o.leb(d.n);
    o.copy(d.a, 0, d.n);
    return { bytes: o.a.subarray(0, o.n), helperTable, kept: K, gotoSites, directSites };
  };

  return { merge };
})();
