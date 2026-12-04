/** Priority 2 (emergency) repeats every `retry` seconds (30 or more) until acknowledged or `expire` seconds (at most 10800) pass. */
export type PushoverOptions = { priority?: -2 | -1 | 0 | 1 | 2; retry?: number; expire?: number };

export async function sendPushover(userKey: string, appToken: string, message: string, title?: string, opts: PushoverOptions = {}) {
  const body = new URLSearchParams({
    token: appToken,
    user: userKey,
    message,
    ...(title ? { title } : {}),
    ...(opts.priority != null ? { priority: String(opts.priority) } : {}),
    ...(opts.priority === 2 ? { retry: String(opts.retry ?? 300), expire: String(opts.expire ?? 3600) } : {}),
  });

  const res = await fetch('https://api.pushover.net/1/messages.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Pushover error ${res.status}: ${text}`);
  }

  return res.json();
}
