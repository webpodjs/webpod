//: pod.share() (docs/design/pod-share.md): a host-only pod booted here (or in the fixture's execution origin, ?exec=1)
// shared with a page that drives it: an iframe of this page, and a window this page opens. window.__share(): what the
// attached pages did, and what became of their processes once they went.
import { Pod } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const exec = params.get("exec") === "1" ? `http://127.0.0.1:${Number(location.port) + 5}/sdk/exec-frame.html` : undefined;
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
const err = (e) => ({ code: e?.code ?? null, message: String(e?.message ?? e) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The attached page's report: it says hello, gets the port, attaches, does its part and posts what it found. */
function attachedPage(win, share, step) {
  return new Promise((resolve) => {
    const onMessage = (e) => {
      if (e.source !== win) return;
      if (e.data?.type === "hello") win.postMessage({ type: "pod", step }, location.origin, [share.port]);
      else if (e.data?.type === "report") {
        removeEventListener("message", onMessage);
        resolve(e.data.report);
      }
    };
    addEventListener("message", onMessage);
  });
}

/** Waits for a file of the workspace (a process's SIGHUP handler writes it), up to `ms`. */
async function waitFile(pod, path, ms) {
  const t0 = performance.now();
  for (;;) {
    const got = await pod.fs.readFile(path, "utf8").catch(() => null);
    // (the process's write may be under way: its file there, empty)
    if (got) return { text: got, ms: Math.round(performance.now() - t0) };
    if (performance.now() - t0 > ms) return { text: null, ms: Math.round(performance.now() - t0) };
    await sleep(100);
  }
}

/** Boots the fixture's host-only pod (in this page, or in the execution origin). */
async function bootPod(podId) {
  return Pod.boot({
    guest: false,
    executionOrigin: exec ?? false,
    engine: {
      fs: { url: "/pkg/fs-worker/dist/worker.js", init: { podId, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, options: { onLog } },
      net: { url: "/pkg/net-worker/dist/worker.js", options: { onLog } },
      onLog,
    },
    hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
  });
}

const persisted = (win, type) => win.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));

// The back/forward cache (synthetic page transitions, as tests/pod-bfcache.spec.ts has them): the attached iframe going in
// detaches (its process gets SIGHUP), and coming back its pod says "released"; this page going in revokes its shares.
window.__shareBfcache = async () => {
  const out = {};
  const pod = await bootPod("pod-share-bf-" + Date.now());
  try {
    const frame = document.createElement("iframe");
    frame.src = "./attached.html";
    document.body.append(frame);
    out.attached = await attachedPage(frame.contentWindow, pod.share({ allow: { spawn: true } }), "bf");
    persisted(frame.contentWindow, "pagehide");
    out.hup = await waitFile(pod, "/workspace/hup-bf.txt", 10_000);
    persisted(frame.contentWindow, "pageshow");
    await sleep(50);
    out.released = frame.contentWindow.__released ?? null;
    if (!exec) {
      const frame2 = document.createElement("iframe");
      frame2.src = "./attached.html";
      document.body.append(frame2);
      const share = pod.share({ allow: { fs: true } });
      out.sharerAttached = await attachedPage(frame2.contentWindow, share, "bf-sharer");
      persisted(window, "pagehide");
      out.shareState = share.state;
      await sleep(100);
      out.afterSharerCached = await frame2.contentWindow.__afterRevoke;
    }
  } catch (e) {
    out.error = err(e);
  }
  await pod.dispose().catch(() => {});
  return out;
};

window.__share = async () => {
  const podId = "pod-share-" + Date.now();
  const out = {};
  let pod;
  try {
    pod = await Pod.boot({
      guest: false,
      executionOrigin: exec ?? false,
      engine: {
        fs: { url: "/pkg/fs-worker/dist/worker.js", init: { podId, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, options: { onLog } },
        net: { url: "/pkg/net-worker/dist/worker.js", options: { onLog } },
        onLog,
      },
      hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
    });
  } catch (e) {
    return { boot: err(e), logs: logs.slice(-5) };
  }
  try {
    await pod.fs.writeFile("/workspace/from-sharer.txt", "the sharer's");
    // 1. An iframe of this page: it detaches (dispose), its process gets SIGHUP.
    const share = pod.share({ allow: { fs: true, spawn: true, net: true } });
    const states = [share.state];
    share.on("attach", () => states.push("attach"));
    share.on("detach", () => states.push("detach"));
    const frame = document.createElement("iframe");
    frame.src = "./attached.html";
    document.body.append(frame);
    out.iframe = await attachedPage(frame.contentWindow, share, "dispose");
    out.iframeHup = await waitFile(pod, "/workspace/hup-dispose.txt", 10_000);
    out.states = states;
    out.fromAttached = await pod.fs.readFile("/workspace/from-attached.txt", "utf8").catch((e) => e.code);
    // 2. The iframe goes away without detaching: the share notices (its port's close, or the pings), SIGHUP.
    const second = pod.share({ allow: { spawn: true } });
    const frame2 = document.createElement("iframe");
    frame2.src = "./attached.html";
    document.body.append(frame2);
    out.removed = await attachedPage(frame2.contentWindow, second, "stay");
    frame2.remove();
    out.removedHup = await waitFile(pod, "/workspace/hup-stay.txt", 40_000);
    out.removedState = second.state;
    // 3. A window this page opens (WebDSH's "open in WebCode"): the port goes over window.opener's channel.
    const third = pod.share({ allow: { fs: true, spawn: true, net: true }, onDetach: "kill" });
    const win = open("./attached.html?opener=1", "_blank");
    out.opener = await attachedPage(win, third, "dispose");
    win.close();
    // 4. Revoked: the attached page's pod ends.
    const fourth = pod.share({ allow: { fs: true } });
    const frame4 = document.createElement("iframe");
    frame4.src = "./attached.html";
    document.body.append(frame4);
    const revoked = attachedPage(frame4.contentWindow, fourth, "revoked");
    // (the page says once it attached: then the share is revoked here)
    await new Promise((r) => fourth.on("attach", r));
    await sleep(100);
    fourth.revoke();
    out.revoked = await revoked;
  } catch (e) {
    out.error = err(e);
  }
  out.logs = logs.filter((l) => /^(warn|error)/.test(l)).slice(-10);
  await pod.dispose();
  return out;
};
