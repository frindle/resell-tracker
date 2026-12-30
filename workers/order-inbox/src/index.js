import { announce, handleEmail, handleFetch } from './handlers.js';

export default {
  async email(message, env, ctx) {
    if (await handleEmail(message, env)) ctx.waitUntil(announce(env));
  },
  // shortcut: mail stored by the addy.io webhook waits for the next poll, announce it here if that path is ever used for orders that can't wait.
  async fetch(request, env) {
    return handleFetch(request, env);
  },
};
