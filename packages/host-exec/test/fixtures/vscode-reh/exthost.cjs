// An ExtensionHost connection to the REH server, as the workbench makes one (VS Code's PersistentProtocol: a 13-byte
// header, type, id, ack and length): WebSocket upgrade without frames, the auth / sign / connectionType handshake,
// then the extension host's Ready, the init data, its Initialized. A server listens on 5173 meanwhile, for the
// extension host's port finder; EXTHOST_WAIT ms after Initialized it ends.
const net = require('net'), http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
module.exports = async (log, ms, serverPid) => {
  let sock = null, dummy = null, acks = null;
  try { await connect(); } finally { clearInterval(acks); sock?.destroy(); dummy?.close(); }
  async function connect() {
    const product = JSON.parse(fs.readFileSync('product.json', 'utf8'));
    const data = path.join(process.cwd(), '.vsdata');
    dummy = http.createServer((q, r) => r.end('dummy')).listen(5173, '127.0.0.1');
    await new Promise((r) => dummy.once('listening', r));
    sock = net.connect(3999, '127.0.0.1');
    await new Promise((r, j) => { sock.once('connect', r); sock.once('error', j); });
    const token = crypto.randomUUID();
    sock.write('GET /?reconnectionToken=' + token + '&reconnection=false&skipWebSocketFrames=true HTTP/1.1\r\nHost: 127.0.0.1:3999\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
    let buf = Buffer.alloc(0), upgraded = false, outId = 0, inId = 0;
    const waiters = [], msgs = [];
    const take = (pred, what, t = 30000) => new Promise((res, rej) => {
      const i = msgs.findIndex(pred);
      if (i >= 0) return res(msgs.splice(i, 1)[0]);
      const w = { pred, res, timer: setTimeout(() => rej(new Error('timeout waiting for ' + what + ' at ' + ms() + ' ms')), t) };
      waiters.push(w);
    });
    const deliver = (m) => {
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.res(m); } else msgs.push(m);
    };
    const send = (type, payload) => {
      const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      const h = Buffer.alloc(13);
      h.writeUInt8(type, 0); h.writeUInt32BE(type === 1 ? ++outId : 0, 1); h.writeUInt32BE(inId, 5); h.writeUInt32BE(body.length, 9);
      sock.write(Buffer.concat([h, body]));
    };
    let rpcText = '';
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const e = buf.indexOf('\r\n\r\n');
        if (e < 0) return;
        const head = buf.subarray(0, e).toString();
        buf = buf.subarray(e + 4);
        upgraded = true;
        deliver({ upgrade: head.split('\r\n')[0] });
      }
      while (buf.length >= 13) {
        const type = buf.readUInt8(0), id = buf.readUInt32BE(1), size = buf.readUInt32BE(9);
        if (buf.length < 13 + size) break;
        const body = buf.subarray(13, 13 + size);
        buf = buf.subarray(13 + size);
        if (type === 1) { inId = id; rpcText += body.toString('latin1'); }
        deliver({ type, id, body });
      }
    });
    acks = setInterval(() => send(3, Buffer.alloc(0)), 1000);
    const up = await take((m) => m.upgrade, 'upgrade');
    log('upgrade', up.upgrade.split(' ')[1]);
    send(2, JSON.stringify({ type: 'auth', auth: '00000000000000000000', data: 'webpod' }));
    const sign = JSON.parse((await take((m) => m.type === 2, 'sign')).body.toString());
    log('sign', sign.type);
    send(2, JSON.stringify({ type: 'connectionType', commit: product.commit, signedData: sign.data, desiredConnectionType: 2, args: { language: 'en' } }));
    const started = await take((m) => m.type === 2, 'connectionType answer');
    log('exthost connection', started.body.toString());
    const ready = await take((m) => m.type === 1 && m.body.length === 1 && m.body[0] === 2, 'Ready', Number(process.env.READY_TIMEOUT ?? 60000));
    process.stderr.write('[drive] exthost ready at ' + ms() + ' ms\n');
    log('exthost ready', !!ready);
    const remote = (p) => ({ scheme: 'vscode-remote', authority: 'webpod', path: p });
    const init = {
      version: product.version, quality: product.quality, commit: product.commit, parentPid: process.env.PARENT_PID ? serverPid : 0,
      environment: { isExtensionDevelopmentDebug: false, appName: product.nameLong, appHost: 'web', appRoot: remote(process.cwd()), appLanguage: 'en', isExtensionTelemetryLoggingOnly: false, appUriScheme: 'vscode', globalStorageHome: remote(data + '/globalStorage'), workspaceStorageHome: remote(data + '/workspaceStorage'), extensionLogLevel: [] },
      workspace: null, extensions: { versionId: 0, allExtensions: [], activationEvents: {}, myExtensions: [] },
      telemetryInfo: { sessionId: 's', machineId: 'm', sqmId: '', devDeviceId: '', firstSessionDate: new Date().toISOString() },
      logLevel: 1, loggers: [], logsLocation: remote(data + '/logs'), autoStart: true,
      remote: { isRemote: true, authority: 'webpod', connectionData: null }, consoleForward: { includeStack: false, logNative: false }, uiKind: 2,
    };
    send(1, JSON.stringify(init));
    await take((m) => m.type === 1 && m.body.length === 1 && m.body[0] === 1, 'Initialized', 60000);
    process.stderr.write('[drive] exthost initialized at ' + ms() + ' ms\n');
    log('exthost initialized');
    await new Promise((r) => setTimeout(r, Number(process.env.EXTHOST_WAIT ?? 4000)));
    process.stderr.write('[drive] the extension host\'s RPC calls: ' + [...new Set(rpcText.match(/\$[A-Za-z]+/g) ?? [])].join(' ') + '\n');
  }
};
