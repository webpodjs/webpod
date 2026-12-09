/** Version of the control channel between an app and its execution origin (exec/client.ts, exec/frame.ts). */
export const EXEC_PROTOCOL = 2;

/** A frame that boots with `waitFor: "workspace"` (0.5 on): one of its ready message's features. */
export const WORKSPACE_FIRST = "waitFor:workspace";

/** What a frame of this SDK does beyond the protocol's version (its ready message's features). */
export const FEATURES = [WORKSPACE_FIRST];
