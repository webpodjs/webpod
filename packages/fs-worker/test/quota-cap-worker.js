// What a browser counts against the origin's quota for files written through sync access handles
// (navigator.storage.estimate()), and what gives it back. WebKit (Playwright 1.65, Linux) counts
// about 1 MiB for each such file, kept after close, truncate and for a while after removal; Chromium
// reserves the same while the handle is open and gives it back on close; createWritable takes none.
onmessage = async ({ data: { n = 20, bytes = 1024 } }) => {
  const mb = (x) => Math.round(x / 1e4) / 100;
  const usage = async () => (await navigator.storage.estimate()).usage;
  const root = await navigator.storage.getDirectory();
  const dir = (name) => root.getDirectoryHandle(`quota-cap-${name}-${Date.now()}`, { create: true });
  const data = new Uint8Array(bytes);
  const r = { n, bytes, quotaMB: mb((await navigator.storage.estimate()).quota) };
  const step = async (name, f) => {
    const before = await usage();
    await f();
    r[name] = mb((await usage()) - before);
  };
  let d = await dir("open");
  const open = [];
  await step("syncOpen", async () => {
    for (let i = 0; i < n; i++) {
      const h = await (await d.getFileHandle("f" + i, { create: true })).createSyncAccessHandle();
      h.write(data, { at: 0 });
      h.flush();
      open.push(h);
    }
  });
  await step("syncClosed", async () => open.splice(0).forEach((h) => h.close()));
  await step("removed", async () => {
    for (let i = 0; i < n; i++) await d.removeEntry("f" + i);
  });
  await step("after5s", () => new Promise((res) => setTimeout(res, 5000)));
  d = await dir("writable");
  await step("writable", async () => {
    for (let i = 0; i < n; i++) {
      const s = await (await d.getFileHandle("f" + i, { create: true })).createWritable();
      await s.write(data);
      await s.close();
    }
  });
  d = await dir("read");
  await step("syncReadOnly", async () => {
    for (let i = 0; i < n; i++) {
      await (await (await d.getFileHandle("f" + i, { create: true })).createWritable()).close();
      const h = await (await d.getFileHandle("f" + i)).createSyncAccessHandle();
      h.getSize();
      h.close();
    }
  });
  r.totalMB = mb(await usage());
  for await (const name of root.keys()) if (name.startsWith("quota-cap-")) await root.removeEntry(name, { recursive: true });
  postMessage(r);
};
