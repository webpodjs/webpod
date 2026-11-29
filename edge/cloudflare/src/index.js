// webpod edge on Cloudflare: L4 relay (Durable Objects, /v1/connect) and CORS proxy (/v1/fetch).

import { handleCors } from "./cors.js";
import { locationHint } from "./placement.js";

export { RelaySession } from "./relay.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/v1/connect") {
      let hint;
      try {
        hint = locationHint(url, request.cf, env);
      } catch (e) {
        return new Response(`${e.message}\n`, { status: 400 });
      }
      // One Durable Object per relay session: sessions spread over the network. The session's
      // audit lines record where it was asked for (colo, country) and the hint.
      const id = env.RELAY.newUniqueId();
      const forwarded = new Request(request);
      forwarded.headers.set("X-Webpod-Placement", JSON.stringify({ hint, colo: request.cf?.colo ?? null, country: request.cf?.country ?? null }));
      return env.RELAY.get(id, hint ? { locationHint: hint } : undefined).fetch(forwarded);
    }
    if (pathname === "/v1/fetch") return handleCors(request, env);
    return new Response("webpod edge: /v1/connect (relay), /v1/fetch (CORS proxy)\n", { status: 404 });
  },
};
