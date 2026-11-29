// Types of the virtual module served by @webpod/vite-plugin:
//   /// <reference types="@webpod/vite-plugin/client" />
declare module "virtual:webpod" {
  import type { NetworkOptions, Pod } from "@webpod/sdk";

  /** URL prefix of the assets, e.g. "/webpod/". */
  export const base: string;
  export const urls: {
    engineManifest: string;
    fsWorker: string;
    netWorker: string | null;
    /** The preview service worker (pod.net.expose), scope `base`. */
    serviceWorker: string;
  };
  /** Images configured in the plugin, by name. */
  export const images: Record<string, { imageUrl: string; manifestUrl: string }>;
  /** Options for `pod.net.expose(port, preview)`. */
  export const preview: { serviceWorker: string; scope: string };
  /** The plugin's `devRelay` under `vite dev` (null otherwise): `network: { relay: devRelay }`. */
  export const devRelay: { url: string; getToken: () => Promise<string> } | null;

  export interface BootPodOptions {
    /** Image name from the plugin's `images` (default: the first). */
    image?: string;
    /** Pod id: names its persistent data disk (OPFS). Default "webpod". */
    id?: string;
    /** Guest RAM, default "1GiB". */
    memory?: string | number;
    cpus?: number;
    /** Data disk size in bytes, default 512 MiB (OPFS quota counts it in full once formatted). */
    dataSize?: number;
    /** Shared /workspace (9P; needs engine support). Default false. */
    workspace?: boolean;
    /** Guest networking options; `false` for none. */
    network?: false | NetworkOptions;
    /** Extra FS Worker init fields (e.g. `restore`). */
    fs?: Record<string, unknown>;
    /** Register the preview service worker before booting (default true). */
    preview?: boolean;
    onLog?: (level: string, text: string) => void;
    onConsole?: (bytes: Uint8Array) => void;
  }

  export function bootPod(options?: BootPodOptions): Promise<Pod>;
  /** Registers the preview service worker and waits until it is active (bootPod does it). */
  export function registerPreview(): Promise<ServiceWorkerRegistration | null>;
}
