// @webpodjs/sdk: high-level JS API (Pod.boot / spawn / fs / net).
import { Pod } from "./pod.js";
export { Pod };
export type { PodNet } from "./pod.js";
export type { PodSocket } from "./net/client.js";
export type { ExposeOptions } from "./net/preview.js";
export type { NetworkOptions, NetworkRoute, NetworkVia } from "./net/options.js";
export type { InboundCommand, InboundReply } from "./net/protocol.js";
export { WebPodError } from "./errors.js";
export type { WebPodErrorCode } from "./errors.js";
export { detectFeatures } from "./features.js";
export type { Features } from "./features.js";
export { ensureCrossOriginIsolation } from "./coi.js";
export type { CrossOriginIsolationOptions, CrossOriginIsolationResult } from "./coi.js";
export { parseSize } from "./units.js";
export { iterate, withAsyncIterator } from "./streams.js";
export { createAgentBackend } from "./agent/backend.js";
export { createFsRouter } from "./fs-router.js";
export { createWorkspaceFs } from "./fs/workspace.js";
export { exportTar, importTar } from "./fs/tar.js";
export type { TarImportResult } from "./fs/tar.js";
export type { WorkspaceFs, WorkspaceFsOptions } from "./fs/workspace.js";
export { createEngineBackend } from "./host/backend.js";
export type { RemoteBackend } from "./exec/client.js";
export type { ExecutionEngineOptions, FsWorkerSpec, NetWorkerSpec } from "./exec/options.js";
export type { HostExecFallback, HostExecOptions, HostNet, HostExecStatus, HostRunner, HostSessions, HostWorkerLike, PodHostExec } from "./host-exec/controller.js";
export type { HostSession, HostSessionRef } from "./host-exec/protocol.js";
export type { EngineBackend, EngineOptions, PodSnapshots } from "./host/backend.js";
export { PodHost, PreparedEngine } from "./host/controller.js";
export type {
  BlockAttachment,
  BootEvent,
  ChannelInfo,
  DeviceSpec,
  DeviceRings,
  EngineExit,
  EngineManifest,
  EngineWorker,
  NetAttachment,
  PodHostOptions,
  PrepareOptions,
  ShareAttachment,
} from "./host/controller.js";
export { DeviceWorker, fsWorker, lanIndex, netWorker } from "./host/devices.js";
export type { DeviceWorkerLike, DeviceWorkerOptions, FsEphemeral, FsVolume, FsSnapshots, FsWorkerAttachment, NetPortSink, NetWorkerAttachment, NetWorkerOptions, SnapshotInfo } from "./host/devices.js";
export { ringByteChannel } from "./host/channel.js";
export type { ByteChannel, RingRef } from "./host/channel.js";
export { RingConsumer, RingError, RingProducer, createRing, initRing, waitReadable, waitWritable } from "./host/ring.js";
export type { AgentBackend, AgentBackendOptions, AgentTransport, CaInstallResult } from "./agent/backend.js";
export { SIGNAL_NUMBERS } from "./types.js";
export type * from "./types.js";

export const VERSION = "0.0.0";

/**
 * The SDK's own execution origin for this version (docs/deploy.md, "Execution origin"): where pods
 * with host processes run by default (Pod.defaultExecutionOrigin). Its assets are under the same
 * version: relative to this page, ../engine/, ../fs-worker/, ../net-worker/, ../host-exec/.
 */
export const DEFAULT_EXECUTION_ORIGIN = `https://webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`;
Pod.defaultExecutionOrigin = DEFAULT_EXECUTION_ORIGIN;
