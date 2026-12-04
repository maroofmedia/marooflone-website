import { onRequest as handleSubscribe } from "./functions/api/subscribe.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/subscribe" || url.pathname === "/api/subscribe/") {
      return handleSubscribe({ request, env, ctx });
    }

    return env.ASSETS.fetch(request);
  },
};
