// A code execution sandbox for an AI agent's tool calls, on one webpod pod. No framework:
//
//   const sandbox = await createSandbox({ allow: ["api.github.com"] });
//   const r = await sandbox.run({ code: "console.log(1 + 1)" });   // { stdout: "2\n", exitCode: 0, ... }
//
// The guest has no network except the allowed hosts (net Worker routes: mode "none" plus one
// "fetch" route per host) and, with a relay, the allowed raw TCP endpoints (`tcp:
// ["github.com:22"]`, one "relay" route each); each run gets its own directory; runs are killed
// after timeoutMs.
import { bootPod } from "virtual:webpod";

const ROOT = "/sandbox";
const MAX_OUTPUT = 1 << 20;

async function collect(stream, limit) {
  const dec = new TextDecoder();
  let text = "";
  let truncated = false;
  for await (const chunk of stream) {
    if (text.length < limit) text += dec.decode(chunk, { stream: true });
    else truncated = true;
  }
  return { text: text.slice(0, limit), truncated };
}

/**
 * `allow`: hosts the code may reach over HTTP(S) (through the browser's fetch()). `tcp`:
 * `"host:port"` endpoints it may reach over raw TCP (databases, SSH, git), through `relay` (`{ url,
 * token }` or `{ url, getToken }`, docs/deploy.md). Nothing else is reachable.
 */
export async function createSandbox({ id = "agent-sandbox", allow = [], tcp = [], relay, memory = "1GiB", onConsole } = {}) {
  if (tcp.length && !relay) throw new Error("tcp endpoints need a relay: createSandbox({ tcp, relay: { url, getToken } })");
  const routes = allow.map((host) => ({ host, via: "fetch" }));
  for (const endpoint of tcp) {
    const i = endpoint.lastIndexOf(":");
    const port = Number(endpoint.slice(i + 1));
    if (i <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad tcp endpoint ${endpoint} (host:port)`);
    routes.push({ host: endpoint.slice(0, i), ports: port, protocol: "tcp", via: "relay" });
  }
  const pod = await bootPod({
    image: "node",
    id,
    memory,
    network: { mode: "none", ...(relay ? { relay } : {}), routes },
    onConsole,
  });
  await pod.fs.mkdir(ROOT, { recursive: true });
  let job = 0;

  return {
    pod,

    /**
     * Runs `code` (JavaScript, with Node) in a fresh directory that also holds `files`
     * ({ name: text }). Resolves with its output, exit status, duration and whether the
     * timeout killed it.
     */
    async run({ code, files = {}, args = [], timeoutMs = 30_000, env = {} }) {
      const dir = `${ROOT}/job-${++job}`;
      await pod.fs.mkdir(dir, { recursive: true });
      for (const [name, text] of Object.entries({ ...files, "main.mjs": code })) {
        if (name.includes("/") || name.startsWith(".")) throw new Error(`bad file name ${name}`);
        await pod.fs.writeFile(`${dir}/${name}`, text);
      }
      const t0 = performance.now();
      const proc = pod.spawn("node", ["main.mjs", ...args], { cwd: dir, env, stdin: "" });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void proc.kill("SIGKILL");
      }, timeoutMs);
      const [stdout, stderr, status] = await Promise.all([collect(proc.stdout, MAX_OUTPUT), collect(proc.stderr, MAX_OUTPUT), proc.exit]);
      clearTimeout(timer);
      return {
        dir,
        exitCode: status.code,
        signal: status.signal,
        timedOut,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated,
        durationMs: Math.round(performance.now() - t0),
      };
    },

    readFile: (path) => pod.fs.readFile(path.startsWith("/") ? path : `${ROOT}/${path}`, "utf8"),
    writeFile: (path, text) => pod.fs.writeFile(path.startsWith("/") ? path : `${ROOT}/${path}`, text),
    async listFiles(dir = ROOT) {
      return (await pod.fs.readdir(dir)).map((e) => `${e.name}${e.type === "dir" ? "/" : ""}`);
    },
    dispose: () => pod.dispose(),
  };
}
