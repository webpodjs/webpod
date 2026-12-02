// A DNS server for tests: UDP and TCP (RFC 7766, queries pipelined on a connection) on one port, answering
// from a small zone, and a log of the queries it got.
//
//   const dns = await startDnsServer();     // { port, queries: [{ proto, name, type }], count(name, type), close() }
//
// The zone (ZONE, below; a name's records by type): unknown names are NXDOMAIN, a known name without the type is
// NOERROR with no data, both with the zone's SOA. A CNAME is followed within the zone (the answer has the CNAME, then
// the target's records). Answers carry the A records of the names they mention in the additional section, as real
// servers do (webpod takes them out). Special names: servfail.<zone> (SERVFAIL), slow.<zone> (no answer), late.<zone>
// (answered 100 ms after the others: out of order on a TCP connection). Over UDP an answer larger than the query's EDNS0
// size (else 512 bytes) comes with no records and TC set; over TCP it comes whole.

import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';

export const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, HINFO: 13, MX: 15, TXT: 16, AAAA: 28, SRV: 33, NAPTR: 35, OPT: 41, TLSA: 52, ANY: 255, CAA: 257 };
const NAMES = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));

export const ORIGIN = 't200.test';
const SOA = { SOA: [['ns1.t200.test', 'hostmaster.t200.test', 2026120201, 7200, 900, 1209600, 30]] };
const txtBig = Array.from({ length: 12 }, (_, i) => ['record ' + i + ' ' + 'x'.repeat(60)]);
export const ZONE = {
  't200.test': {
    ...SOA,
    NS: ['ns1.t200.test', 'ns2.t200.test'],
    MX: [[10, 'mx1.t200.test'], [20, 'mx2.t200.test']],
    TXT: [['v=spf1 -all'], ['chunk one', 'chunk two']],
    CAA: [[0, 'issue', 'letsencrypt.org'], [128, 'iodef', 'mailto:security@t200.test']],
    NAPTR: [[100, 10, 'S', 'SIP+D2U', '', '_sip._udp.t200.test']],
    A: ['192.0.2.10'],
    AAAA: ['2001:db8::10'],
  },
  '_sip._tcp.t200.test': { SRV: [[10, 60, 5060, 'sip1.t200.test'], [20, 40, 5061, 'sip2.t200.test']] },
  '_443._tcp.t200.test': { TLSA: [[3, 1, 1, Buffer.alloc(32, 0xab)]] },
  'alias.t200.test': { CNAME: ['t200.test'] },
  '_sip._tcp.alias.t200.test': { CNAME: ['_sip._tcp.t200.test'] },
  'big.t200.test': { TXT: txtBig },
  // ANY: every record of the name (no addresses: webpod takes those out).
  'any.t200.test': { MX: [[5, 'mx1.t200.test']], TXT: [['any']], SRV: [[1, 2, 3, 'sip1.t200.test']], CAA: [[0, 'issue', 'ca.test']], HINFO: [['cpu', 'os']] },
  // Only HINFO, as RFC 8482 answers ANY.
  'rfc8482.t200.test': { HINFO: [['RFC8482', '']] },
  '10.2.0.192.in-addr.arpa': { PTR: ['t200.test'] },
  'sip1.t200.test': { A: ['192.0.2.11'] },
  'sip2.t200.test': { A: ['192.0.2.12'] },
  'mx1.t200.test': { A: ['192.0.2.13'] },
  'mx2.t200.test': { A: ['192.0.2.14'], AAAA: ['2001:db8::14'] },
  'ns1.t200.test': { A: ['192.0.2.15'] },
  'ns2.t200.test': { A: ['192.0.2.16'] },
  'late.t200.test': { TXT: [['late']] },
};
const TTL = 120;

function name(out, n) {
  for (const l of n.split('.').filter(Boolean)) { out.push(l.length, ...Buffer.from(l)); }
  out.push(0);
}
const u16 = (out, v) => out.push(v >> 8, v & 255);
const u32 = (out, v) => out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const chars = (out, s) => { const b = Buffer.from(s, 'latin1'); out.push(b.length, ...b); };

function rdata(type, d) {
  const out = [];
  switch (type) {
    case 'A': out.push(...d.split('.').map(Number)); break;
    case 'AAAA': {
      const [h, t] = d.split('::');
      const a = h ? h.split(':') : [], b = t ? t.split(':') : [];
      for (const g of [...a, ...Array(8 - a.length - b.length).fill('0'), ...b]) u16(out, parseInt(g, 16));
      break;
    }
    case 'NS': case 'CNAME': case 'PTR': name(out, d); break;
    case 'MX': u16(out, d[0]); name(out, d[1]); break;
    case 'TXT': for (const s of d) chars(out, s); break;
    case 'HINFO': chars(out, d[0]); chars(out, d[1]); break;
    case 'SRV': u16(out, d[0]); u16(out, d[1]); u16(out, d[2]); name(out, d[3]); break;
    case 'SOA': name(out, d[0]); name(out, d[1]); for (const v of d.slice(2)) u32(out, v); break;
    case 'CAA': out.push(d[0]); chars(out, d[1]); out.push(...Buffer.from(d[2])); break;
    case 'NAPTR': u16(out, d[0]); u16(out, d[1]); chars(out, d[2]); chars(out, d[3]); chars(out, d[4]); name(out, d[5]); break;
    case 'TLSA': out.push(d[0], d[1], d[2], ...d[3]); break;
  }
  return out;
}

function record(out, owner, type, data, ttl = TTL) {
  name(out, owner);
  u16(out, TYPES[type]); u16(out, 1); u32(out, ttl);
  const r = rdata(type, data);
  u16(out, r.length);
  out.push(...r);
}

function readName(m, pos) {
  const labels = [];
  for (let hops = 0; hops < 64; hops++) {
    const len = m[pos];
    if (len === undefined) return null;
    if (len >= 0xc0) { pos = ((len & 0x3f) << 8) | m[pos + 1]; continue; }
    if (len === 0) return labels.join('.');
    labels.push(m.subarray(pos + 1, pos + 1 + len).toString('latin1'));
    pos += 1 + len;
  }
  return null;
}

function parseQuery(m) {
  if (m.length < 12) return null;
  let pos = 12;
  while (m[pos] !== 0 && pos < m.length) pos += m[pos] + 1;
  const qname = readName(m, 12);
  const qtype = m.readUInt16BE(pos + 1);
  pos += 5;
  // EDNS0: the OPT record's class is the UDP size the client takes.
  let edns = null;
  if (m.readUInt16BE(10) >= 1 && m[pos] === 0 && m.readUInt16BE(pos + 1) === TYPES.OPT) edns = m.readUInt16BE(pos + 3);
  return { id: m.readUInt16BE(0), rd: (m[2] & 1) !== 0, qname, qtype, edns };
}

/** The answer to a query (null: none). */
export function answer(q, zone = ZONE) {
  const lower = q.qname.toLowerCase();
  if (lower === 'slow.' + ORIGIN) return null;
  const an = [], ns = [], ar = [];
  let rcode = 0;
  const mentions = new Set();
  if (lower === 'servfail.' + ORIGIN) rcode = 2;
  else {
    let owner = lower;
    for (let hops = 0; hops < 8; hops++) {
      const rrs = zone[owner];
      if (!rrs) { if (owner === lower) rcode = 3; break; }
      const type = NAMES[q.qtype];
      if (rrs.CNAME && q.qtype !== TYPES.CNAME && q.qtype !== TYPES.ANY) { an.push([owner, 'CNAME', rrs.CNAME[0]]); mentions.add(rrs.CNAME[0]); owner = rrs.CNAME[0]; continue; }
      const types = q.qtype === TYPES.ANY ? Object.keys(rrs) : rrs[type] ? [type] : [];
      for (const t of types) for (const d of rrs[t]) {
        an.push([owner, t, d]);
        if (t === 'MX') mentions.add(d[1]);
        if (t === 'SRV') mentions.add(d[3]);
        if (t === 'NS' || t === 'CNAME') mentions.add(d);
      }
      break;
    }
    if (q.qtype === TYPES.CNAME) for (const [, t, d] of an) if (t === 'CNAME') for (const a of zone[d]?.A ?? []) an.push([d, 'A', a]);
    for (const m of mentions) for (const t of ['A', 'AAAA']) for (const a of zone[m]?.[t] ?? []) ar.push([m, t, a]);
    if (!an.length) ns.push([ORIGIN, 'SOA', SOA.SOA[0]]);
  }
  const head = [];
  u16(head, q.id);
  head.push(0x80 | 0x04 | (q.rd ? 1 : 0), 0x80 | rcode);
  const body = [];
  name(body, q.qname); u16(body, q.qtype); u16(body, 1);
  for (const [o, t, d] of an) record(body, o, t, d);
  for (const [o, t, d] of ns) record(body, o, t, d, 30);
  for (const [o, t, d] of ar) record(body, o, t, d);
  const counts = [];
  for (const n of [1, an.length, ns.length, ar.length]) u16(counts, n);
  return Buffer.from([...head, ...counts, ...body]);
}

function truncated(q) {
  const out = [];
  u16(out, q.id);
  out.push(0x80 | 0x04 | 0x02 | (q.rd ? 1 : 0), 0x80);
  for (const n of [1, 0, 0, 0]) u16(out, n);
  name(out, q.qname); u16(out, q.qtype); u16(out, 1);
  return Buffer.from(out);
}

export async function startDnsServer({ host = '127.0.0.1', port = 0, zone = ZONE } = {}) {
  const queries = [];
  const log = (proto, q) => queries.push({ proto, name: q.qname, type: NAMES[q.qtype] ?? q.qtype, edns: q.edns });
  const later = (q, f) => (q.qname.toLowerCase() === 'late.' + ORIGIN ? setTimeout(f, 100) : f());
  const tcp = createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const m = buf.subarray(2, 2 + buf.readUInt16BE(0));
        buf = buf.subarray(2 + m.length);
        const q = parseQuery(m);
        if (!q) continue;
        log('tcp', q);
        const r = answer(q, zone);
        if (r) later(q, () => { const len = Buffer.alloc(2); len.writeUInt16BE(r.length); if (!sock.destroyed) sock.write(Buffer.concat([len, r])); });
      }
    });
  });
  await new Promise((res, rej) => tcp.once('error', rej).listen(port, host, res));
  const udp = createSocket('udp4');
  udp.on('message', (m, from) => {
    const q = parseQuery(m);
    if (!q) return;
    log('udp', q);
    let r = answer(q, zone);
    if (!r) return;
    if (r.length > Math.max(512, q.edns ?? 512)) r = truncated(q);
    later(q, () => udp.send(r, from.port, from.address));
  });
  await new Promise((res, rej) => udp.once('error', rej).bind(tcp.address().port, host, res));
  return {
    port: tcp.address().port,
    queries,
    count: (n, t) => queries.filter((q) => q.name.toLowerCase() === n && q.type === t).length,
    close: () => { tcp.close(); udp.close(); },
  };
}
