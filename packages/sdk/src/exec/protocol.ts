/** Version of the control channel between an app and its execution origin (exec/client.ts, exec/frame.ts). */
export const EXEC_PROTOCOL = 2;

/** A frame that boots with `waitFor: "workspace"` (0.5 on): one of its ready message's features. */
export const WORKSPACE_FIRST = "waitFor:workspace";

/** A frame that boots with `guest: "on-demand"` and answers attachGuest (0.6 on). */
export const ATTACH_GUEST = "attachGuest";

/** A frame whose spawn takes an IPC channel's port (SpawnOptions.ipc) as its fourth port (0.7.0 on). */
export const SPAWN_IPC = "spawn:ipc";

/** A frame that shares its pods with other pages (pod.share(): the share op, shareState events; 0.8.0 on). */
export const SHARE = "share";

/** A frame that resolves a built-in image (BootOptions.image) to its own copy when the app gives no engine.fs (0.8.2 on). */
export const BUILTIN_IMAGE = "image:builtin";

/** What a frame of this SDK does beyond the protocol's version (its ready message's features). */
export const FEATURES = [WORKSPACE_FIRST, ATTACH_GUEST, SPAWN_IPC, SHARE, BUILTIN_IMAGE];
