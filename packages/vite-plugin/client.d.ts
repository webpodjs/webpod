// Types of the virtual module served by @webpodjs/vite-plugin:
//   /// <reference types="@webpodjs/vite-plugin/client" />
declare module "virtual:webpod" {
  import type { NetworkOptions, Pod } from "@webpodjs/sdk";

  /** URL prefix of the assets, in the installed SDK's version's directory (webpodexec.top's layout), e.g. "/webpod/v0.5.0/". */
  export const base: string;
  export const urls: {
    engineManifest: string;
    fsWorker: string;
    netWorker: string | null;
    /** The preview service worker (pod.net.expose), scope `base`. */
    serviceWorker: string;
  };
  /**
   * Images configured in the plugin, by name (`boot`: their boot snapshot, when built; `bootVariants`: its variants of
   * other guest RAMs, the image's `boot-<ram>/` directories).
   */
  export const images: Record<string, { imageUrl: string; manifestUrl: string; boot?: string; bootVariants?: string[] }>;
  /**
   * Options for `pod.net.expose(port, preview)`: the SDK's default preview origin, or with the plugin's
   * `previewOrigin` the relay of that preview origin; with `previewOrigin: false` (or an unreleased SDK, whose
   * default it is) the preview service worker on the app's origin.
   */
  export const preview: { serviceWorker?: string; scope?: string; relay?: string | false };
  /** The plugin's `devRelay` under `vite dev` (null otherwise): `network: { relay: devRelay }`. */
  export const devRelay: { url: string; getToken: () => Promise<string> } | null;

  export interface BootPodOptions {
    /** Image name from the plugin's `images` (default: the first). */
    image?: string;
    /** Pod id: names its persistent data disk (OPFS). Default "webpod". */
    id?: string;
    /** Guest RAM; default: the boot snapshot's (`webpod-build snapshot --ram`, 1 GiB), else "1GiB". */
    memory?: string | number;
    cpus?: number;
    /** Data disk size in bytes, default 2 GiB (quota is used for what the guest writes). */
    dataSize?: number;
    /** Extra kernel arguments; default: the boot snapshot's (`init_on_free=1`), else none. */
    cmdline?: string;
    /**
     * A new pod resumes this boot snapshot (a `webpod-build snapshot` directory URL) instead of
     * booting Linux. Default: the image's `boot` and its variants (the SDK takes the one of `memory`, or on a phone or
     * tablet the one of the least memory); several URLs: those variants; `false` for none.
     */
    boot?: string | string[] | false;
    /**
     * `"always"`: resume the boot snapshot on the snapshot's data disk again at every boot (what the guest changed
     * outside `/workspace`, `$HOME` and `/tmp` is discarded). Default `"first"`: the pod's first boot takes the
     * snapshot's data disk, later ones resume on the pod's own (a snapshot of 0.5's webpod-build) or boot cold (older).
     */
    bootSnapshotResume?: "first" | "always";
    /** Shared /workspace (9P, live between the page and the guest). Default true. */
    workspace?: boolean;
    /** Guest networking options; `false` for none. */
    network?: false | NetworkOptions;
    /** Extra FS Worker init fields (e.g. `restore`). */
    fs?: Record<string, unknown>;
    /** Register the preview service worker before booting (default true). */
    preview?: boolean;
    /** Engine and Worker logs. Default: warnings and errors go to the browser console. */
    onLog?: (level: string, text: string) => void;
    onConsole?: (bytes: Uint8Array) => void;
    /** Pod.boot's `hostExec` (experimental: node on the host; needs `fs: { workspace: { localPaths: [] } }`). */
    hostExec?: import("@webpodjs/sdk").HostExecOptions;
    /** Pod.boot's `tools`: launchers for these tool packages, downloaded on first use (default: the image's build.json `tools`). */
    tools?: import("@webpodjs/sdk").ToolLock[];
    /**
     * The execution origin: `false` boots the pod in this page (host processes too: only for code you trust); the
     * URL of an `exec-frame.html` boots it in that deploy of the execution origin's files (the same version's, e.g.
     * `"https://exec.example.net/webpod/v0.4.1/sdk/exec-frame.html"`), chosen at run time. Default: the plugin's.
     */
    executionOrigin?: false | string;
    /**
     * Pod.boot's `waitFor`: `"host"` resolves once the workspace and host processes are ready, the guest booting on
     * (`pod.ready.guest`); `"workspace"` once the workspace is, host processes starting on (`pod.ready.host`). Default `"guest"`.
     */
    waitFor?: "workspace" | "host" | "guest";
    /** Pod.boot's `ephemeral`: nothing of the pod is kept (its data disk, workspace and $HOME in memory); `id` names no storage then. */
    ephemeral?: boolean | { maxBytes?: number; cache?: boolean };
  }

  export function bootPod(options?: BootPodOptions): Promise<Pod>;
  /** Registers the preview service worker and waits until it is active (bootPod does it; null with a preview origin). */
  export function registerPreview(): Promise<ServiceWorkerRegistration | null>;
}
