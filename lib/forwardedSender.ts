// Mail reaches the app through a forwarding service (addy.io style) that rewrites From. The forwarder's headers are
// only believed when the message came in through our own MX (first header is its Received line, and the topmost
// Authentication-Results is the MX's), the MX's DMARC verdict is for the From domain, that exact domain is listed in
// FORWARDER_FROM_DOMAINS, and the forwarder's own record shows the original sender's DKIM passed. No domain is
// hardcoded; an unset FORWARDER_FROM_DOMAINS trusts nothing.
import { emailAddresses } from './emailParse.ts';

export type HeaderLine = { key: string; line: string };

const domainOf = (addr: string): string => addr.slice(addr.lastIndexOf('@') + 1).toLowerCase();

const unfold = (line: string, key: string): string =>
  line.replace(/\r?\n[ \t]+/g, ' ').replace(new RegExp(`^\\s*${key}\\s*:`, 'i'), '').replace(/\([^)]*\)/g, ' ');

type Result = { method: string; result: string; domains: string[]; headerFrom: string | null };

/** The method results of one Authentication-Results value (comments removed). */
function results(value: string): Result[] {
  const out: Result[] = [];
  for (const seg of value.split(';').slice(1)) {
    const m = /^\s*([a-z0-9-]+)\s*=\s*([a-z]+)/i.exec(seg);
    if (!m) continue;
    const domains: string[] = [];
    let headerFrom: string | null = null;
    for (const t of seg.matchAll(/header\.(d|i|from)\s*=\s*"?([^\s";]+)/gi)) {
      const v = t[2].toLowerCase();
      if (t[1].toLowerCase() === 'from') headerFrom = v.slice(v.lastIndexOf('@') + 1);
      else domains.push(v.slice(v.lastIndexOf('@') + 1));
    }
    // The form "dkim=pass user@domain header.s=...".
    for (const t of seg.matchAll(/(?:^|\s)<?([^\s<>@=;]+@[^\s<>;]+)>?(?=\s|$)/g)) domains.push(domainOf(t[1]));
    out.push({ method: m[1].toLowerCase(), result: m[2].toLowerCase(), domains, headerFrom });
  }
  return out;
}

export type TrustedForward = { originalSender: string; originalTo: string };

const MX_ID = 'mx.cloudflare.net';

/** The exact, lowercased domains of FORWARDER_FROM_DOMAINS (comma-separated). */
function forwarderDomains(env: string | undefined): Set<string> {
  return new Set((env ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
}

/**
 * The forwarder's original sender and original recipient when the message can be trusted, else null.
 * `headers` are the raw header lines in order, top to bottom; `from` the addresses of the From header.
 * `forwarderFromDomains` defaults to the env FORWARDER_FROM_DOMAINS.
 */
export function trustedForward(
  input: { headers: readonly HeaderLine[]; from: readonly string[] | undefined; forwarderFromDomains?: string },
): TrustedForward | null {
  const allowed = forwarderDomains(input.forwarderFromDomains ?? process.env.FORWARDER_FROM_DOMAINS);
  if (allowed.size === 0) return null;
  const keyOf = (h: HeaderLine) => h.key.toLowerCase();
  const top = input.headers[0];
  // Our MX puts its own Received line first; anything the sender wrote sits below it.
  if (!top || keyOf(top) !== 'received'
    || !/(?:^|\s)by\s+cloudflare-email\.net(?=[\s;]|$)/i.test(unfold(top.line, 'received'))) return null;

  const first = input.headers.findIndex(h => keyOf(h) === 'authentication-results');
  const senders = input.headers.filter(h => keyOf(h) === 'x-anonaddy-original-sender');
  const tos = input.headers.filter(h => keyOf(h) === 'x-anonaddy-original-to');
  const fwdAuth = input.headers.filter(h => keyOf(h) === 'x-anonaddy-authentication-results');
  if (first < 0 || senders.length !== 1 || fwdAuth.length !== 1 || tos.length !== 1) return null;
  // A forwarder header above the MX's own was not added by a hop we trust.
  if (input.headers.some((h, i) => i < first && keyOf(h).startsWith('x-anonaddy-'))) return null;

  const fromAddrs = (input.from ?? []).map(a => a.toLowerCase()).filter(a => a.includes('@'));
  if (fromAddrs.length !== 1) return null;
  const d = domainOf(fromAddrs[0]);
  if (!allowed.has(d)) return null;

  // Only the topmost Authentication-Results, and only when the MX itself wrote it.
  const mxValue = unfold(input.headers[first].line, 'authentication-results');
  if (mxValue.split(';')[0].trim().toLowerCase() !== MX_ID) return null;
  const mx = results(mxValue);
  const dkimOk = mx.some(r => r.method === 'dkim' && r.result === 'pass' && r.domains.includes(d));
  const dmarcOk = mx.some(r => r.method === 'dmarc' && r.result === 'pass' && r.headerFrom === d);
  if (!dkimOk || !dmarcOk) return null;

  const orig = emailAddresses(unfold(senders[0].line, 'x-anonaddy-original-sender'));
  const origTo = emailAddresses(unfold(tos[0].line, 'x-anonaddy-original-to'));
  if (orig.length !== 1 || origTo.length !== 1) return null;
  const od = domainOf(orig[0]);
  const fwd = results(unfold(fwdAuth[0].line, 'x-anonaddy-authentication-results'));
  const aligned = fwd.some(r => r.method === 'dkim' && r.result === 'pass'
    && r.domains.some(x => x.includes('.') && (od === x || od.endsWith(`.${x}`))));
  return aligned ? { originalSender: orig[0], originalTo: origTo[0] } : null;
}

/** The same decision for a parsed message (mailparser's headerLines and from). */
export function trustedForwardFromParsed(
  parsed: { headerLines?: readonly HeaderLine[]; from?: { value: readonly { address?: string }[] } },
  forwarderFromDomains?: string,
): TrustedForward | null {
  return trustedForward({
    headers: (parsed.headerLines ?? []).map(h => ({ key: h.key, line: h.line })),
    from: parsed.from?.value.map(v => v.address ?? ''),
    ...(forwarderFromDomains !== undefined ? { forwarderFromDomains } : {}),
  });
}

/** The address of X-AnonAddy-Original-Sender when it can be trusted, else null. */
export function trustedOriginalSender(input: Parameters<typeof trustedForward>[0]): string | null {
  return trustedForward(input)?.originalSender ?? null;
}
