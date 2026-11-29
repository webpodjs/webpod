// @webpod/sdk: high-level JS API (Pod.boot / spawn / fs / net).
export { Pod } from "./pod.js";
export { WebPodError } from "./errors.js";
export type { WebPodErrorCode } from "./errors.js";
export { detectFeatures } from "./features.js";
export type { Features } from "./features.js";
export { ensureCrossOriginIsolation } from "./coi.js";
export type { CrossOriginIsolationOptions, CrossOriginIsolationResult } from "./coi.js";
export { parseSize } from "./units.js";
export { createAgentBackend } from "./agent/backend.js";
export { createFsRouter } from "./fs-router.js";
export type { AgentBackend, AgentBackendOptions, AgentTransport, CaInstallResult } from "./agent/backend.js";
export { SIGNAL_NUMBERS } from "./types.js";
export type * from "./types.js";

export const VERSION = "0.0.0";
