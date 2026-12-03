// Whether regular node in the guest loads a prebuilt addon, from the file alone (impl-napi.js: node-gyp-build's install
// test): the guest is node:22-alpine, musl's dynamic linker under node 22's process.dlopen. Only a yes the guest
// bears out; anything this cannot tell is a no (the guest then says, as before). What it looks at:
//   - an ELF64 x86-64 shared object whose DT_NEEDED the guest's node has loaded already: musl's own names (load_library
//     takes lib{c,pthread,rt,m,dl,util,xnet}.<anything>, glibc's sonames included, as musl itself) and node's
//     libstdc++.so.6 and libgcc_s.so.1;
//   - every symbol it needs (undefined, not weak) one the guest has (guest-abi.js, generated from the image): node's
//     N-API, musl's exports (with get_lfs64's <name>64 for <name>), or libstdc++'s and libgcc_s's exports, by name
//     (musl's loader takes no version: Alpine's libstdc++ has none). Nothing else node exports either (V8's and node's
//     C++ API: an addon of one node version). musl defers a missing function of a PLT or GOT relocation under
//     RTLD_LAZY instead of failing, but the module's init may call it: that is a no here too;
//   - an N-API module (napi_register_module_v1, or the napi_module_register of NAPI_MODULE) whose
//     node_api_module_get_api_version_v1, if it has one, returns a version the guest's node takes;
//   - no relocation musl does not apply to a dlopen'ed object (IRELATIVE, an IFUNC; TPOFF64, initial-exec TLS).
import { guestAbi } from "./guest-abi.js";

const MUSL_OWN = /^lib(?:c|pthread|rt|m|dl|util|xnet)\./;
const NEEDED = (n) => MUSL_OWN.test(n) || n === "libstdc++.so.6" || n === "libgcc_s.so.1";
// musl's ldso/dynlink.c get_lfs64.
const LFS64 = new Set([
  "aio_cancel aio_error aio_fsync aio_read aio_return aio_suspend aio_write alphasort creat fallocate fgetpos fopen",
  "freopen fseeko fsetpos fstat fstatat fstatfs fstatvfs ftello ftruncate ftw getdents getrlimit glob globfree lio_listio",
  "lockf lseek lstat mkostemp mkostemps mkstemp mkstemps mmap nftw open openat posix_fadvise posix_fallocate pread preadv",
  "prlimit pwrite pwritev readdir scandir sendfile setrlimit stat statfs statvfs tmpfile truncate versionsort __fxstat",
  "__fxstatat __lxstat __xstat",
].join(" ").split(" "));
// Relocations musl applies (arch/x86_64/reloc.h): NONE, 64, PC32, COPY, GLOB_DAT, JUMP_SLOT, RELATIVE, DTPMOD64,
// DTPOFF64, TLSDESC; not TPOFF64 here, nor IRELATIVE.
const RELOCS = new Set([0, 1, 2, 5, 6, 7, 8, 16, 17, 36]);
const td = new TextDecoder();
/** FNV-1a (32 bits) of a symbol's name: libstdc++'s and libgcc_s's exports are kept as these (guest-abi.js). */
export function symbolHash(name) {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
// The table, parsed when an addon is first looked at (guest-abi.js).
let abi = null;
const guest = () => {
  if (abi) return abi;
  const { libc, napi, napiVersion, cxx } = guestAbi(), set = (lines) => new Set(lines.join(" ").split(" "));
  const bytes = Uint8Array.from(atob(cxx.join("")), (c) => c.charCodeAt(0)), words = new DataView(bytes.buffer), hashes = new Set();
  for (let o = 0; o + 4 <= bytes.length; o += 4) hashes.add(words.getUint32(o, true));
  return (abi = { libc: set(libc), napi: set(napi), napiVersion, cxx: hashes });
};
// A symbol the guest has: node's N-API, musl's (an LFS64 name as get_lfs64 maps it), libstdc++'s or libgcc_s's.
function present(name) {
  const { libc, napi, cxx } = guest();
  if (napi.has(name) || libc.has(name)) return true;
  if (name === "readdir64_r" ? libc.has("readdir_r") : name.endsWith("64") && LFS64.has(name.slice(0, -2)) && libc.has(name.slice(0, -2))) return true;
  return !/^(?:napi|node_api)_/.test(name) && cxx.has(symbolHash(name));
}

/** The dynamic parts of an ELF64 x86-64 shared object (an executable too: exec), from its section headers, else null. */
export function elfDynamic(b, exec = false) {
  if (b.length < 64 || b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46 || b[4] !== 2 || b[5] !== 1) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), u64 = (o) => Number(v.getBigUint64(o, true));
  const type = v.getUint16(16, true);
  if (!(type === 3 || (exec && type === 2)) || v.getUint16(18, true) !== 62) return null;
  const shoff = u64(40), shentsize = v.getUint16(58, true), shnum = v.getUint16(60, true);
  if (!shoff || shentsize < 64 || shoff + shnum * shentsize > b.length) return null;
  const sec = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    sec.push({ type: v.getUint32(o + 4, true), off: u64(o + 24), size: u64(o + 32), link: v.getUint32(o + 40, true) });
  }
  const inFile = (s) => s && s.off + s.size <= b.length;
  const str = (s, at) => { let e = s.off + at; while (e < s.off + s.size && b[e] !== 0) e++; return td.decode(b.subarray(s.off + at, e)); };
  const dynsym = sec.find((s) => s.type === 11), dynamic = sec.find((s) => s.type === 6);
  if (!inFile(dynsym) || !inFile(dynamic) || !inFile(sec[dynsym.link]) || !inFile(sec[dynamic.link])) return null;
  const needed = [];
  for (let o = dynamic.off; o + 16 <= dynamic.off + dynamic.size; o += 16) {
    const tag = u64(o);
    if (tag === 0) break;
    if (tag === 1) needed.push(str(sec[dynamic.link], u64(o + 8)));
  }
  const syms = [];
  for (let i = 1, n = Math.floor(dynsym.size / 24); i < n; i++) {
    const o = dynsym.off + i * 24, info = b[o + 4];
    syms.push({ name: str(sec[dynsym.link], v.getUint32(o, true)), bind: info >> 4, type: info & 0xf, shndx: v.getUint16(o + 6, true), value: u64(o + 8) });
  }
  const relocs = new Set();
  for (const s of sec) if (s.type === 4 && inFile(s)) for (let o = s.off; o + 24 <= s.off + s.size; o += 24) relocs.add(v.getUint32(o + 8, true));
  // A virtual address's bytes (the PT_LOAD segments).
  const phoff = u64(32), phentsize = v.getUint16(54, true), loads = [];
  for (let i = 0, n = v.getUint16(56, true); i < n; i++) {
    const o = phoff + i * phentsize;
    if (o + 56 <= b.length && v.getUint32(o, true) === 1) loads.push({ off: u64(o + 8), vaddr: u64(o + 16), size: u64(o + 32) });
  }
  const at = (va, n) => { const l = loads.find((x) => va >= x.vaddr && va + n <= x.vaddr + x.size); return l && l.off + va - l.vaddr + n <= b.length ? b.subarray(l.off + va - l.vaddr, l.off + va - l.vaddr + n) : null; };
  return { needed, syms, relocs, at };
}

// node_api_module_get_api_version_v1's constant: mov $imm32, %eax; ret (or that within push %rbp; mov %rsp, %rbp and
// pop %rbp), after an endbr64 (-fcf-protection, Ubuntu's GCC by default).
function apiVersion(code) {
  if (!code) return null;
  if (code[0] === 0xf3 && code[1] === 0x0f && code[2] === 0x1e && code[3] === 0xfa) code = code.subarray(4);
  const imm = (i) => code[i] | (code[i + 1] << 8) | (code[i + 2] << 16) | (code[i + 3] << 24);
  if (code[0] === 0xb8 && code[5] === 0xc3) return imm(1) >>> 0;
  if (code[0] === 0x55 && code[1] === 0x48 && code[2] === 0x89 && code[3] === 0xe5 && code[4] === 0xb8 && code[9] === 0x5d && code[10] === 0xc3) return imm(5) >>> 0;
  return null;
}

export function guestLoads(b) {
  const e = elfDynamic(b);
  if (!e || !e.needed.every(NEEDED) || [...e.relocs].some((t) => !RELOCS.has(t))) return false;
  let napi = false;
  for (const s of e.syms) {
    if (s.shndx !== 0) {
      // GNU IFUNC
      if (s.type === 10) return false;
      if (s.name === "napi_register_module_v1") napi = true;
      if (s.name === "node_api_module_get_api_version_v1") {
        const n = apiVersion(e.at(s.value, 15) ?? e.at(s.value, 11));
        if (n === null || (n > guest().napiVersion && n !== 0x7fffffff)) return false;
      }
    } else if (s.name && s.bind !== 2) {
      if (!present(s.name)) return false;
      if (s.name === "napi_module_register") napi = true;
    }
  }
  return napi;
}
