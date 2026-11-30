import { useEffect, useRef, useState } from "react";
import type { ExitStatus, SpawnOptions } from "@webpodjs/sdk";
import { usePod } from "./context.js";

export interface ProcessState {
  /** stdout and stderr so far, as text (the last `maxOutput` characters). */
  output: string;
  running: boolean;
  exit: ExitStatus | null;
  error: Error | null;
  /** Sends a signal (default SIGTERM). */
  kill: (signal?: Parameters<import("@webpodjs/sdk").PodProcess["kill"]>[0]) => void;
}

/**
 * Runs `command` in the pod while the component is mounted (again when `command`, `args` or
 * `deps` change) and collects its output. `null` command: nothing runs.
 */
export function useProcess(command: string | null, args: string[] = [], options: SpawnOptions & { maxOutput?: number } = {}, deps: unknown[] = []): ProcessState {
  const { pod } = usePod();
  const [output, setOutput] = useState("");
  const [running, setRunning] = useState(false);
  const [exit, setExit] = useState<ExitStatus | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const kill = useRef<ProcessState["kill"]>(() => {});
  useEffect(() => {
    if (!pod || command === null) return;
    const max = options.maxOutput ?? 100_000;
    setOutput("");
    setExit(null);
    setError(null);
    setRunning(true);
    let live = true;
    const proc = pod.spawn(command, args, options);
    kill.current = (signal) => void proc.kill(signal ?? "SIGTERM").catch(() => {});
    const collect = async (stream: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || !live) break;
        const text = dec.decode(value, { stream: true });
        setOutput((o) => (o + text).slice(-max));
      }
    };
    void collect(proc.stdout).catch(() => {});
    void collect(proc.stderr).catch(() => {});
    proc.exit.then(
      (s) => {
        if (!live) return;
        setExit(s);
        setRunning(false);
      },
      (e: unknown) => {
        if (!live) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setRunning(false);
      },
    );
    return () => {
      live = false;
      void proc.kill("SIGTERM").catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pod, command, JSON.stringify(args), ...deps]);
  return { output, running, exit, error, kill: (s) => kill.current(s) };
}
