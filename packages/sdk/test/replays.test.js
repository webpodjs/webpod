// The FS Worker's replay tracking (packages/fs-worker/src/replays.js): which page changes the
// guest is still replaying, what waits for them, and which guest events watchers see.
import assert from "node:assert/strict";
import test from "node:test";

import { EXPECT_TIMEOUT_MS, REPLAY_TIMEOUT_MS, Replays, related } from "../../fs-worker/src/replays.js";

const page = (type, path, dir) => ({ origin: "page", type, path, ...(dir ? { dir: true } : {}) });
const host = (type, path, dir) => ({ origin: "page", host: true, type, path, ...(dir ? { dir: true } : {}) });
const guest = (type, path, dir) => ({ origin: "guest", type, path, ...(dir ? { dir: true } : {}) });
const tick = () => new Promise((r) => setTimeout(r, 0));

function clock() {
  let t = 0;
  const r = new Replays(() => t);
  return { r, advance: (ms) => (t += ms) };
}

test("related paths: the same, under or above, by segment", () => {
  assert.ok(related("/workspace/a", "/workspace/a"));
  assert.ok(related("/workspace/a", "/workspace/a/b/c"));
  assert.ok(related("/workspace/a/b", "/workspace"));
  assert.ok(!related("/workspace/a", "/workspace/ab"));
  assert.ok(!related("/workspace/a/x", "/workspace/a/y"));
});

test("a created file is pending until the guest links it back; its replay events are not reported", () => {
  const { r } = clock();
  assert.deepEqual(r.record([page("create", "/w/f"), page("modify", "/w/f")], true), [page("create", "/w/f"), page("modify", "/w/f")]);
  assert.equal(r.size, 1, "modifies are not replayed away");
  // rename(f, f.~wp), link(f.~wp, f): not done until the temporary name is gone too.
  assert.deepEqual(r.record([guest("delete", "/w/f"), guest("create", "/w/f.~wp"), guest("create", "/w/f")], true), []);
  assert.equal(r.size, 1);
  // unlink(f.~wp)
  assert.deepEqual(r.record([guest("delete", "/w/f.~wp")], true), []);
  assert.equal(r.size, 0);
  // An older agent renames it back: done at its last event as well.
  r.record([page("create", "/w/g")], true);
  r.record([guest("delete", "/w/g"), guest("create", "/w/g.~wp"), guest("delete", "/w/g.~wp")], true);
  assert.equal(r.size, 1);
  r.record([guest("create", "/w/g")], true);
  assert.equal(r.size, 0);
  // Later guest changes are reported again.
  assert.deepEqual(r.record([guest("modify", "/w/f")], true), [guest("modify", "/w/f")]);
});

test("directories complete on create (made again) or modify (touched); deletes on delete", () => {
  const { r } = clock();
  r.record([page("create", "/w/empty", true), page("create", "/w/full", true), page("delete", "/w/gone")], true);
  // rmdir + mkdir
  assert.deepEqual(r.record([guest("delete", "/w/empty", true), guest("create", "/w/empty", true)], true), []);
  assert.equal(r.size, 2);
  // utimensat
  assert.deepEqual(r.record([guest("modify", "/w/full", true)], true), []);
  assert.equal(r.size, 1);
  // create + unlink
  assert.deepEqual(r.record([guest("create", "/w/gone"), guest("delete", "/w/gone")], true), []);
  assert.equal(r.size, 0);
});

test("the agent replays in order: one done means the ones before it are done (or were skipped)", () => {
  const { r } = clock();
  // Created, then removed with its directory before the agent got to it: that replay is skipped.
  r.record([page("create", "/w/d/f"), page("delete", "/w/d/f"), page("delete", "/w/d", true), page("create", "/w/x")], true);
  assert.equal(r.size, 3);
  r.record([guest("create", "/w/x"), guest("delete", "/w/x.~wp")], true);
  assert.equal(r.size, 0);
});

test("nothing is pending while the guest has not mounted the share", () => {
  const { r } = clock();
  r.record([page("create", "/w/f")], false);
  assert.equal(r.size, 0);
  assert.equal(r.clear(["/w/f"]), undefined);
});

test("clear: ops on, under or above a replayed path wait for it", async () => {
  const { r } = clock();
  r.record([page("create", "/w/d/f")], true);
  assert.equal(r.clear(["/w/other"]), undefined, "unrelated paths go on at once");
  let order = [];
  r.clear(["/w/d/f"]).then(() => order.push("file"));
  r.clear(["/w/d"]).then(() => order.push("dir"));
  await tick();
  assert.deepEqual(order, []);
  r.record([guest("delete", "/w/d/f"), guest("create", "/w/d/f.~wp"), guest("create", "/w/d/f"), guest("delete", "/w/d/f.~wp")], true);
  await tick();
  assert.deepEqual(order, ["file", "dir"], "in the order they asked");
});

test("reads wait only for a replay of the path itself; pendingType", async () => {
  const { r } = clock();
  r.record([page("create", "/w/d/f"), page("delete", "/w/g")], true);
  assert.equal(r.clear(["/w/d"], true), undefined, "a listing of the parent goes on");
  assert.equal(r.pendingType("/w/d/f"), "create");
  assert.equal(r.pendingType("/w/g"), "delete");
  assert.equal(r.pendingType("/w/d"), undefined);
  let read = false;
  r.clear(["/w/d/f"], true).then(() => (read = true));
  assert.notEqual(r.clear(["/w/d"]), undefined, "a change to the parent still waits");
  r.record([guest("create", "/w/d/f"), guest("delete", "/w/d/f.~wp")], true);
  await tick();
  assert.equal(read, true);
  assert.equal(r.pendingType("/w/d/f"), undefined);
  assert.equal(r.pendingType("/w/g"), "delete", "a later replay is still pending");
});

test("settle waits for the replays pending when it was asked, not for later ones", async () => {
  const { r } = clock();
  r.record([page("create", "/w/a")], true);
  let settled = false;
  r.settle().then(() => (settled = true));
  r.record([page("create", "/w/b")], true);
  await tick();
  assert.equal(settled, false);
  r.record([guest("create", "/w/a"), guest("delete", "/w/a.~wp")], true);
  await tick();
  assert.equal(settled, true);
  assert.equal(r.size, 1);
});

test("replays without progress are given up; progress keeps a backlog pending", async () => {
  const { r, advance } = clock();
  r.record([page("create", "/w/a"), page("create", "/w/b"), page("create", "/w/c")], true);
  let cleared = false;
  r.clear(["/w/c"]).then(() => (cleared = true));
  advance(REPLAY_TIMEOUT_MS - 1);
  r.record([guest("create", "/w/a"), guest("delete", "/w/a.~wp")], true); // the agent is working through them
  advance(REPLAY_TIMEOUT_MS - 1);
  r.tick();
  await tick();
  assert.equal(cleared, false, "still in progress");
  advance(2);
  r.tick();
  await tick();
  assert.equal(cleared, true, "no progress for the timeout");
  assert.equal(r.size, 0);
});

test("replayed(seq): the agent confirmed the batches up to seq, no guest event needed", async () => {
  const { r } = clock();
  r.record([page("create", "/w/a"), page("create", "/w/b")], true);
  const upTo = r.seq;
  r.record([page("create", "/w/c")], true);
  let settled = false;
  r.settle().then(() => (settled = true));
  r.replayed(upTo);
  assert.equal(r.size, 1, "c is in a later batch");
  await tick();
  assert.equal(settled, false);
  r.replayed(r.seq);
  await tick();
  assert.equal(settled, true);
  assert.equal(r.size, 0);
});

test("a host change is not pending until the guest starts to replay it; then it is, until done", async () => {
  const { r } = clock();
  // Reported as the page's (without the host flag), but nothing waits: the guest may never replay it.
  assert.deepEqual(r.record([host("create", "/w/f")], true), [page("create", "/w/f")]);
  assert.equal(r.size, 0);
  assert.equal(r.busy, false);
  assert.equal(r.clear(["/w/f"]), undefined);
  assert.equal(r.pendingType("/w/f"), undefined);
  await r.settle();
  // The agent renames it away: from now on host requests on it wait.
  assert.deepEqual(r.record([guest("delete", "/w/f"), guest("create", "/w/f.~wp")], true), []);
  assert.equal(r.pendingType("/w/f"), "create");
  let cleared = false;
  void r.clear(["/w/f"]).then(() => (cleared = true));
  assert.deepEqual(r.record([guest("create", "/w/f")], true), []);
  await tick();
  assert.equal(cleared, false, "still away under its temporary name until that goes");
  assert.deepEqual(r.record([guest("delete", "/w/f.~wp")], true), []);
  await tick();
  assert.equal(cleared, true);
  assert.equal(r.size, 0);
});

test("host deletes start their replay when the guest makes the path again; other guest changes are reported", () => {
  const { r } = clock();
  r.record([host("delete", "/w/d"), host("create", "/w/x")], true);
  // A guest change of another path, and a modify of the expected one: not a replay.
  assert.deepEqual(r.record([guest("create", "/w/other"), guest("modify", "/w/x")], true), [guest("create", "/w/other"), guest("modify", "/w/x")]);
  assert.equal(r.size, 0);
  assert.deepEqual(r.record([guest("create", "/w/d")], true), []);
  assert.equal(r.pendingType("/w/d"), "delete");
  assert.deepEqual(r.record([guest("delete", "/w/d")], true), []);
  assert.equal(r.size, 0);
});

test("clearChildren waits for the replays of a directory's entries, of any kind, and not deeper", async () => {
  const { r } = clock();
  r.record([host("delete", "/w/d/f"), host("create", "/w/d/g"), host("create", "/w/d/s/deep")], true);
  // The guest makes /w/d/f again (its delete's replay begins; the agent replays in order).
  r.record([guest("create", "/w/d/f")], true);
  assert.equal(r.clearChildren(["/w/x"]), undefined);
  assert.equal(r.clearChildren(["/w"]), undefined, "an entry's entry is not the directory's");
  let d = false;
  void r.clearChildren(["/w/d"]).then(() => (d = true));
  await tick();
  assert.equal(d, false);
  r.record([guest("delete", "/w/d/f")], true);
  await tick();
  assert.equal(d, true);
  // /w/d/g's create: linked back while its temporary name is there too, an entry more for a moment.
  r.record([guest("delete", "/w/d/g"), guest("create", "/w/d/g.~wp"), guest("create", "/w/d/g")], true);
  let g = false;
  void r.clearChildren(["/w/d"]).then(() => (g = true));
  await tick();
  assert.equal(g, false);
  r.record([guest("delete", "/w/d/g.~wp")], true);
  await tick();
  assert.equal(g, true);
  // A replay deeper down (/w/d/s/deep) is not one of /w/d's entries.
  r.record([guest("delete", "/w/d/s/deep"), guest("create", "/w/d/s/deep.~wp")], true);
  assert.equal(r.clearChildren(["/w/d"]), undefined);
  assert.ok(r.clearChildren(["/w/d/s"]));
  r.record([guest("create", "/w/d/s/deep"), guest("delete", "/w/d/s/deep.~wp")], true);
  assert.equal(r.size, 0);
});

test("expected host replays are forgotten when the agent answers past them, or the guest completes a later one", () => {
  const { r, advance } = clock();
  r.record([host("create", "/w/a")], true);
  r.replayed(r.seq);
  // The agent skipped it (nothing watches): a later guest rename of /w/a is the guest's own.
  assert.deepEqual(r.record([guest("create", "/w/a.~wp")], true), []);
  assert.equal(r.size, 0);
  // Not answered yet: however long the guest's backlog, b's replay is known when the guest gets to it.
  r.record([host("create", "/w/b"), host("create", "/w/c"), host("delete", "/w/d")], true);
  advance(EXPECT_TIMEOUT_MS * 10);
  r.tick();
  assert.deepEqual(r.record([guest("delete", "/w/b"), guest("create", "/w/b.~wp")], true), []);
  assert.equal(r.pendingType("/w/b"), "create");
  r.record([guest("create", "/w/b"), guest("delete", "/w/b.~wp")], true);
  // c skipped (its path changed again), d replayed: c is forgotten.
  assert.deepEqual(r.record([guest("create", "/w/d"), guest("delete", "/w/d")], true), []);
  assert.deepEqual(r.record([guest("delete", "/w/c")], true), [guest("delete", "/w/c")]);
  assert.equal(r.size, 0);
});

test("without the agent's answers, expected host replays stay while the guest goes on replaying the ones before them", () => {
  const { r, advance } = clock();
  r.record([host("create", "/w/a"), host("create", "/w/b"), host("create", "/w/c")], true);
  // The guest replays a, then b, slowly: c is still expected more than EXPECT_TIMEOUT_MS after it was made.
  advance(EXPECT_TIMEOUT_MS - 1);
  r.record([guest("delete", "/w/a"), guest("create", "/w/a.~wp"), guest("create", "/w/a"), guest("delete", "/w/a.~wp")], true);
  advance(EXPECT_TIMEOUT_MS - 1);
  r.record([guest("delete", "/w/b"), guest("create", "/w/b.~wp"), guest("create", "/w/b"), guest("delete", "/w/b.~wp")], true);
  advance(EXPECT_TIMEOUT_MS - 1);
  r.tick();
  assert.deepEqual(r.record([guest("delete", "/w/c"), guest("create", "/w/c.~wp")], true), [], "c's replay is still known");
  assert.equal(r.pendingType("/w/c"), "create");
  r.record([guest("create", "/w/c"), guest("delete", "/w/c.~wp")], true);
  // Without progress for that long, an expected one is given up.
  r.record([host("create", "/w/d")], true);
  advance(EXPECT_TIMEOUT_MS + 1);
  r.tick();
  assert.deepEqual(r.record([guest("delete", "/w/d")], true), [guest("delete", "/w/d")]);
  assert.equal(r.size, 0);
});

test("1000 host creates without a guest watcher: nothing ever waits", () => {
  const { r } = clock();
  for (let i = 0; i < 1000; i++) {
    r.record([host("create", "/w/n" + i), host("modify", "/w/n" + i)], true);
    assert.equal(r.clear(["/w/n" + i]), undefined);
  }
  assert.equal(r.busy, false);
  r.replayed(r.seq);
});

test("ops waiting among many pending replays: a change taken looks at the waiters again only once a replay went", async () => {
  const { r } = clock();
  // 1000 new directories, then 1000 ops under the last of them, each with a change taken on its way (as the FS
  // Worker takes them before an op's gate)
  r.record(Array.from({ length: 1000 }, (_, i) => page("create", `/w/d${i}`, true)), true);
  const waits = [];
  const a = performance.now();
  for (let i = 0; i < 1000; i++) {
    r.record([], true);
    waits.push(r.clear([`/w/d999/f${i}`]));
  }
  const ms = performance.now() - a;
  assert.ok(waits.every((w) => w instanceof Promise));
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
  let done = 0;
  for (const w of waits) void w.then(() => done++);
  r.replayed(r.seq - 1);
  await tick();
  assert.equal(done, 0, "the directory they are under is still pending");
  r.replayed(r.seq);
  await tick();
  assert.equal(done, 1000);
});
