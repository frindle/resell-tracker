/** Priority 2 (emergency) repeats every `retry` seconds (30 or more) until acknowledged or `expire` seconds (at most 10800) pass. */
export type PushoverOptions = { priority?: -2 | -1 | 0 | 1 | 2; retry?: number; expire?: number };

// PUSHOVER_API_BASE points tests at a fake server; unset everywhere else.
const apiBase = () => (process.env.PUSHOVER_API_BASE || 'https://api.pushover.net').replace(/\/+$/, '');
// A Pushover that accepts the connection and never answers used to hang the job that was sending, for good.
const timeoutMs = () => Number(process.env.PUSHOVER_TIMEOUT_MS) || 10_000;

/** What went wrong, short and free of keys: Pushover's own `errors` list when it sent one. */
function reasonFrom(status: number, text: string): string {
  try {
    const errors = (JSON.parse(text) as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length) return `Pushover error ${status}: ${errors.map(String).join('; ')}`.slice(0, 200);
  } catch { /* not JSON */ }
  return `Pushover error ${status}: ${text.slice(0, 120)}`;
}

/** Every send and key check is written down per user (lib/alertHealth.ts), so Settings can say when Pushover last worked. Never throws. */
async function record(userKey: string, appToken: string, error: string | null): Promise<void> {
  try { await (await import('./alertHealth')).recordPushoverResult(userKey, appToken, error); } catch { /* health is a side note: it never breaks a send */ }
}

async function post(path: string, body: URLSearchParams, userKey: string, appToken: string): Promise<unknown> {
  let out: unknown;
  try {
    const res = await fetch(`${apiBase()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs()),
    });
    if (!res.ok) throw new Error(reasonFrom(res.status, await res.text()));
    out = await res.json();
  } catch (e) {
    const err = e instanceof Error && e.name === 'TimeoutError' ? new Error('Pushover did not answer in time') : e;
    await record(userKey, appToken, err instanceof Error ? err.message : String(err));
    throw err;
  }
  await record(userKey, appToken, null);
  return out;
}

export async function sendPushover(userKey: string, appToken: string, message: string, title?: string, opts: PushoverOptions = {}) {
  const body = new URLSearchParams({
    token: appToken,
    user: userKey,
    message,
    ...(title ? { title } : {}),
    ...(opts.priority != null ? { priority: String(opts.priority) } : {}),
    ...(opts.priority === 2 ? { retry: String(opts.retry ?? 300), expire: String(opts.expire ?? 3600) } : {}),
  });
  return post('/1/messages.json', body, userKey, appToken);
}

/** Asks Pushover whether the key and token are good, without sending anything to the phone. Throws when they are not. */
export async function checkPushoverKeys(userKey: string, appToken: string) {
  return post('/1/users/validate.json', new URLSearchParams({ token: appToken, user: userKey }), userKey, appToken);
}
