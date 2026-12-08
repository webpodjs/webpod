// internalBinding('os'). The guest's identity (uname, hostname, user) comes from the shim through
// ctx.host.os, so os.* answers as it would in the guest; defaults are for the spike.
import { impls } from "./impls.js";
const t0 = performance.now();
// The realm's own value: node installs its own navigator (built on this binding) during bootstrap.
const hostCpus = globalThis.navigator?.hardwareConcurrency;
Object.assign(impls, {
  os: (ctx) => {
    const os = () => ({ sysname: "Linux", version: "#1 SMP", release: "6.6.0", machine: "x86_64", hostname: "webpod", totalmem: 2 ** 31, freemem: 2 ** 30, uptime: 0, ...ctx.host.os });
    const cpus = () => os().cpus ?? (hostCpus || 1);
    const user = () => ({ uid: ctx.host.uid, gid: ctx.host.gid, username: ctx.host.uid === 0 ? "root" : "user", homedir: ctx.host.env.HOME ?? "/root", shell: "/bin/sh", ...os().user });
    const enc = (v, e) => (e === "buffer" ? ctx.requireBuiltin("buffer").Buffer.from(v) : v);
    return {
      getHostname: () => os().hostname,
      getOSInformation: () => { const o = os(); return [o.sysname, o.version, o.release, o.machine]; },
      getHomeDirectory: () => ctx.host.env.HOME ?? user().homedir,
      // (from the pod's host's start, the controller's boot, as /proc/uptime: else this Worker's)
      getUptime: () => (os().boot ? Math.floor((Date.now() - os().boot) / 1000) : os().uptime + Math.floor((performance.now() - t0) / 1000)),
      getTotalMem: () => os().totalmem,
      getFreeMem: () => os().freemem,
      getLoadAvg: (a) => { a[0] = 0; a[1] = 0; a[2] = 0; },
      getCPUs: () => { const n = cpus(), out = []; for (let i = 0; i < n; i++) out.push("WebPod vCPU", 0, 0, 0, 0, 0, 0); return out; },
      getAvailableParallelism: () => cpus(),
      // The guest's: loopback (IPv4 only), then its NIC when the pod has one (eth0, the net Worker's DHCP lease). yarn 1 said
      // "You don't appear to have an internet connection" with loopback alone.
      getInterfaceAddresses: () => ["lo", "127.0.0.1", "255.0.0.0", "IPv4", "00:00:00:00:00:00", true, -1, ...(os().ifaces ?? []).flatMap((i) => [i.name, i.address, i.netmask, "IPv4", i.mac, false, -1])],
      getUserInfo: (options) => { const u = user(), e = options?.encoding; return { uid: u.uid, gid: u.gid, username: enc(u.username, e), homedir: enc(u.homedir, e), shell: u.shell == null ? null : enc(u.shell, e) }; },
      getPriority: () => 0,
      setPriority: () => 0,
    };
  },
});
