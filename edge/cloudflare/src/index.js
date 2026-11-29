// webpod edge on Cloudflare: L4 relay (Durable Objects, /v1/connect) and CORS proxy (/v1/fetch).

import { handleCors } from "./cors.js";

export { RelaySession } from "./relay.js";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/v1/connect") {
      // One Durable Object per relay session: sessions spread over the network.
      const id = env.RELAY.newUniqueId();
      return env.RELAY.get(id).fetch(request);
    }
    if (pathname === "/v1/fetch") return handleCors(request, env);
    return new Response("webpod edge: /v1/connect (relay), /v1/fetch (CORS proxy)\n", { status: 404 });
  },
};
