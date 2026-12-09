// pod.fs.watch's `exclude` globs (FsWatchOptions): which changes a watcher is not told of.

/** A path segment's glob as a regular expression: `*`, `?`, `[...]` (`[!...]`), `{a,b}` (not nested). */
function segment(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      while (glob[i + 1] === "*") i++;
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      const not = glob[i + 1] === "!" || glob[i + 1] === "^";
      const from = i + (not ? 2 : 1);
      // A "]" first in the class is one of its characters.
      const end = glob.indexOf("]", from + 1);
      if (end < 0) {
        out += "\\[";
        continue;
      }
      out += `[${not ? "^/" : ""}${glob.slice(from, end).replace(/[\\\]^]/g, "\\$&")}]`;
      i = end;
    } else if (c === "{") {
      const end = glob.indexOf("}", i + 1);
      if (end < 0) {
        out += "\\{";
        continue;
      }
      out += `(?:${glob.slice(i + 1, end).split(",").map(segment).join("|")})`;
      i = end;
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

/** A glob of `/`-separated segments as a regular expression; a `**` segment is any number of segments. */
function source(glob: string): string {
  const parts = glob.split("/").filter((p) => p !== "");
  let out = "";
  let slash = false;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== "**") {
      out += (slash ? "/" : "") + segment(parts[i]);
      slash = true;
      continue;
    }
    while (parts[i + 1] === "**") i++;
    if (i < parts.length - 1) {
      out += slash ? "/(?:[^/]+/)*" : "(?:[^/]+/)*";
      slash = false;
    } else {
      out += slash ? "(?:/[^/]+)*" : "[^/]+(?:/[^/]+)*";
    }
  }
  return out;
}

/** One expression for all of `globs`, matching a path that one of them matches or is under one that does. */
function compile(globs: string[]): RegExp | null {
  const sources = globs.map(source).filter((s) => s !== "");
  return sources.length ? new RegExp(`^(?:${sources.join("|")})(?:/.*)?$`) : null;
}

/**
 * Whether a change at a path is excluded from a watch of `root` by `globs`: the path relative to `root` (the
 * absolute path for a glob that starts with `/`) or one of its directories matches one of them. The root itself
 * is never excluded by a relative glob. Undefined without globs.
 */
export function excluder(root: string, globs: readonly string[] | undefined): ((path: string) => boolean) | undefined {
  if (!globs?.length) return undefined;
  const relative = compile(globs.filter((g) => !g.startsWith("/")));
  const absolute = compile(globs.filter((g) => g.startsWith("/")));
  const base = `${root.replace(/\/+$/, "")}/`;
  return (path) => (absolute?.test(path.slice(1)) ?? false) || (relative !== null && path.startsWith(base) && relative.test(path.slice(base.length)));
}
