//: WebSocket egress primitives (webpod-net browser-ws), window and worker.
import { CONTEXTS, runEgress } from './egress';
import { expect, test } from './fixtures';

for (const context of CONTEXTS) {
  test(`egress websocket (${context}): echo, subprotocol, close codes, wss (NET-300..305)`, async ({ page }, testInfo) => {
    const c = await runEgress(page, testInfo, context, ['ws_echo', 'ws_close', 'ws_tls']);
    expect(c.ws_echo).toMatchObject({ protocol: 'echo.v1', text: true, binary: true, mib: { ok: true }, thousand: { inOrder: true } });
    expect(c.ws_close.onMessage).toEqual({ code: 4001, reason: 'bye', wasClean: true });
    expect(c.ws_close.onOpen).toEqual({ code: 4002, reason: 'at-open', wasClean: true });
    expect(c.ws_close.clientClose4999).toBe('accepted');
    expect(c.ws_tls).toEqual({ protocol: 'echo.v1', ok: true });
  });
}
