import { useEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { Terminal } from "@xterm/xterm";
import type { ITerminalOptions } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { ExitStatus } from "@webpodjs/sdk";
import { usePod } from "./context.js";

export interface PodTerminalProps {
  /** Program to run on a PTY. Default `sh`. */
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** xterm.js options (theme, font, ...). */
  options?: ITerminalOptions;
  onExit?: (status: ExitStatus) => void;
  className?: string;
  style?: CSSProperties;
}

/**
 * An interactive terminal: `command` on a PTY in the pod, shown with xterm.js, resized with its
 * container. Import `@xterm/xterm/css/xterm.css` once in the app.
 */
export function PodTerminal({ command = "sh", args = [], cwd, env, options, onExit, className, style }: PodTerminalProps) {
  const { pod } = usePod();
  const host = useRef<HTMLDivElement>(null);
  const exitRef = useRef(onExit);
  exitRef.current = onExit;
  useEffect(() => {
    if (!pod || !host.current) return;
    const term = new Terminal({ cursorBlink: true, convertEol: false, ...options });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();
    const proc = pod.spawn(command, args, { cwd, env, pty: { cols: term.cols, rows: term.rows } });
    const stdin = proc.stdin.getWriter();
    const enc = new TextEncoder();
    const input = term.onData((d) => void stdin.write(enc.encode(d)).catch(() => {}));
    const resize = term.onResize(({ cols, rows }) => void proc.resize({ cols, rows }).catch(() => {}));
    // Fitted in the next frame: resizing the terminal inside the observer's callback changes the
    // layout it observes (WebKit then reports "ResizeObserver loop completed with undelivered
    // notifications" as a page error).
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        try {
          fit.fit();
        } catch {
          // detached
        }
      });
    });
    observer.observe(host.current);
    let done = false;
    void (async () => {
      const reader = proc.stdout.getReader();
      try {
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          term.write(value);
        }
      } catch {
        // process gone
      }
    })();
    proc.exit.then(
      (s) => {
        done = true;
        exitRef.current?.(s);
      },
      () => {
        done = true;
      },
    );
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      input.dispose();
      resize.dispose();
      if (!done) void proc.kill("SIGHUP").catch(() => {});
      stdin.releaseLock();
      term.dispose();
    };
    // Restarts the process when what runs changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pod, command, JSON.stringify(args), cwd, JSON.stringify(env)]);
  return <div ref={host} className={className} style={{ width: "100%", height: "100%", ...style }} />;
}
