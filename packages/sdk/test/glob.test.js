import assert from "node:assert/strict";
import test from "node:test";

import { excluder } from "../dist/fs/glob.js";

const kept = (root, globs, paths) => {
  const excluded = excluder(root, globs);
  return paths.filter((p) => !excluded(p));
};

test("exclude: relative globs, a directory's tree with it", () => {
  const paths = [
    "/w",
    "/w/a.js",
    "/w/node_modules",
    "/w/node_modules/x",
    "/w/node_modules/x/index.js",
    "/w/pkg/node_modules/y/lib/y.js",
    "/w/.git/objects/ab/cd",
    "/w/.git/HEAD",
    "/w/src/node_modules.txt",
  ];
  // VS Code's files.watcherExclude defaults: a package's tree, not node_modules' own entries.
  assert.deepEqual(kept("/w", ["**/node_modules/*/**", "**/.git/objects/**"], paths), [
    "/w",
    "/w/a.js",
    "/w/node_modules",
    "/w/.git/HEAD",
    "/w/src/node_modules.txt",
  ]);
  // A matching directory leaves out what is under it.
  assert.deepEqual(kept("/w/", ["**/node_modules", ".git"], paths), ["/w", "/w/a.js", "/w/src/node_modules.txt"]);
  // Without **, from the watched directory only.
  assert.deepEqual(kept("/w", ["node_modules"], paths), ["/w", "/w/a.js", "/w/pkg/node_modules/y/lib/y.js", "/w/.git/objects/ab/cd", "/w/.git/HEAD", "/w/src/node_modules.txt"]);
  // ** alone: everything below the root, not the root.
  assert.deepEqual(kept("/w", ["**"], paths), ["/w"]);
  assert.equal(excluder("/w", []), undefined);
  assert.equal(excluder("/w", undefined), undefined);
});

test("exclude: *, ?, classes, alternatives, absolute globs, the root /", () => {
  const paths = ["/w/a.js", "/w/b.ts", "/w/c.map", "/w/dir/a.js", "/w/x1", "/w/x2", "/w/xy", "/w/.env", "/w/a+b(1).js", "/w/[x].js"];
  assert.deepEqual(kept("/w", ["*.js"], paths), ["/w/b.ts", "/w/c.map", "/w/dir/a.js", "/w/x1", "/w/x2", "/w/xy", "/w/.env"]);
  assert.deepEqual(kept("/w", ["**/*.{js,map}"], paths), ["/w/b.ts", "/w/x1", "/w/x2", "/w/xy", "/w/.env"]);
  assert.deepEqual(kept("/w", ["x?"], paths), ["/w/a.js", "/w/b.ts", "/w/c.map", "/w/dir/a.js", "/w/.env", "/w/a+b(1).js", "/w/[x].js"]);
  assert.deepEqual(kept("/w", ["x[12]"], paths), ["/w/a.js", "/w/b.ts", "/w/c.map", "/w/dir/a.js", "/w/xy", "/w/.env", "/w/a+b(1).js", "/w/[x].js"]);
  assert.deepEqual(kept("/w", ["x[!12]"], paths), ["/w/a.js", "/w/b.ts", "/w/c.map", "/w/dir/a.js", "/w/x1", "/w/x2", "/w/.env", "/w/a+b(1).js", "/w/[x].js"]);
  // * matches names that start with "."; regex characters are literal.
  assert.deepEqual(kept("/w", ["*env", "a+b(1).js"], paths), ["/w/a.js", "/w/b.ts", "/w/c.map", "/w/dir/a.js", "/w/x1", "/w/x2", "/w/xy", "/w/[x].js"]);
  // An unclosed [ or { is a character.
  assert.deepEqual(kept("/w", ["[x"], ["/w/[x", "/w/x"]), ["/w/x"]);
  assert.deepEqual(kept("/w", ["{x"], ["/w/{x", "/w/x"]), ["/w/x"]);
  // Absolute: against the whole path.
  assert.deepEqual(kept("/w", ["/w/dir", "/other/**"], paths), paths.filter((p) => p !== "/w/dir/a.js"));
  assert.deepEqual(kept("/w", ["/w"], paths), []);
  assert.deepEqual(kept("/", ["**/node_modules"], ["/a", "/node_modules/x", "/w/node_modules"]), ["/a"]);
});
