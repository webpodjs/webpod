import { useCallback, useEffect, useState } from "react";
import type { CSSProperties } from "react";
import type { DirEntry } from "@webpodjs/sdk";
import { usePod } from "./context.js";

export interface PodFileTreeProps {
  /** Directory to show. */
  root: string;
  /** Called with the absolute path of a clicked file. */
  onSelect?: (path: string) => void;
  /** Highlighted path. */
  selected?: string;
  /** Entries to leave out (default: none). */
  filter?: (entry: DirEntry, path: string) => boolean;
  className?: string;
  style?: CSSProperties;
}

const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);
const parent = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 1));

function sorted(entries: DirEntry[]): DirEntry[] {
  return [...entries].sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.name.localeCompare(b.name));
}

/** A lazily loaded directory tree of the pod's file system, kept current with `pod.fs.watch`. */
export function PodFileTree({ root, onSelect, selected, filter, className, style }: PodFileTreeProps) {
  const { pod } = usePod();
  const [dirs, setDirs] = useState<Record<string, DirEntry[]>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set([root]));

  const load = useCallback(
    async (dir: string) => {
      if (!pod) return;
      try {
        const entries = sorted(await pod.fs.readdir(dir));
        setDirs((d) => ({ ...d, [dir]: entries }));
      } catch {
        setDirs((d) => {
          const { [dir]: _gone, ...rest } = d;
          return rest;
        });
      }
    },
    [pod],
  );

  useEffect(() => {
    if (!pod) return;
    void load(root);
    let watcher: { close(): Promise<void> } | null = null;
    let live = true;
    pod.fs
      .watch(root, (events) => {
        const touched = new Set(events.map((e) => (e.type === "overflow" ? e.path : parent(e.path))));
        for (const dir of touched) void load(dir);
      }, { recursive: true })
      .then((w) => (live ? (watcher = w) : void w.close()), () => {});
    return () => {
      live = false;
      void watcher?.close();
    };
  }, [pod, root, load]);

  const toggle = (dir: string) => {
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(dir)) n.delete(dir);
      else {
        n.add(dir);
        if (!dirs[dir]) void load(dir);
      }
      return n;
    });
  };

  const render = (dir: string, depth: number) => (
    <ul style={{ listStyle: "none", margin: 0, paddingLeft: depth ? 12 : 0 }}>
      {(dirs[dir] ?? [])
        .filter((e) => !filter || filter(e, join(dir, e.name)))
        .map((e) => {
          const path = join(dir, e.name);
          const isDir = e.type === "dir";
          return (
            <li key={e.name}>
              <button
                type="button"
                data-path={path}
                onClick={() => (isDir ? toggle(path) : onSelect?.(path))}
                style={{ all: "unset", cursor: "pointer", display: "block", padding: "1px 4px", fontWeight: path === selected ? "bold" : undefined }}
              >
                {isDir ? (open.has(path) ? "▾ " : "▸ ") : "  "}
                {e.name}
              </button>
              {isDir && open.has(path) && render(path, depth + 1)}
            </li>
          );
        })}
    </ul>
  );

  return (
    <div className={className} style={{ fontFamily: "monospace", fontSize: 13, overflow: "auto", ...style }}>
      {render(root, 0)}
    </div>
  );
}
