// Mail reaches the app through a forwarding service (addy.io style) that rewrites From. The original sender is
// only believed when the topmost Authentication-Results (written by our own MX) vouches for the forwarder's
// domain, that domain is the user's own (same site as the delivery address), and the forwarder's own record
// shows the original sender's DKIM passed. Pure; no domain is hardcoded.
import { emailAddresses } from './emailParse.ts';

export type HeaderLine = { key: string; line: string };

const domainOf = (addr: string): string => addr.slice(addr.lastIndexOf('@') + 1).toLowerCase();
const lastTwo = (d: string): string => d.split('.').slice(-2).join('.');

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

/**
 * The address of X-AnonAddy-Original-Sender when it can be trusted, else null.
 * `from` and `to` are the addresses of the From header and of the delivery recipient(s) (envelope recipient and To).
 */
export function trustedOriginalSender(
  input: { headers: readonly HeaderLine[]; from: readonly string[] | undefined; to: readonly string[] },
): string | null {
  const keyOf = (h: HeaderLine) => h.key.toLowerCase();
  const first = input.headers.findIndex(h => keyOf(h) === 'authentication-results');
  const senders = input.headers.filter(h => keyOf(h) === 'x-anonaddy-original-sender');
  const fwdAuth = input.headers.filter(h => keyOf(h) === 'x-anonaddy-authentication-results');
  if (first < 0 || senders.length !== 1 || fwdAuth.length !== 1) return null;
  // A forwarder header above the MX's own was not added by a hop we trust.
  if (input.headers.some((h, i) => i < first && keyOf(h).startsWith('x-anonaddy-'))) return null;

  const fromAddrs = (input.from ?? []).map(a => a.toLowerCase()).filter(a => a.includes('@'));
  if (fromAddrs.length !== 1) return null;
  const d = domainOf(fromAddrs[0]);

  const mx = results(unfold(input.headers[first].line, 'authentication-results'));
  const dkimOk = mx.some(r => r.method === 'dkim' && r.result === 'pass' && r.domains.includes(d));
  const dmarcOk = mx.some(r => r.method === 'dmarc' && r.result === 'pass' && r.headerFrom === d);
  if (!dkimOk || !dmarcOk) return null;

  const site = lastTwo(d);
  const dests = input.to.flatMap(a => emailAddresses(a)).map(domainOf);
  if (!dests.some(x => lastTwo(x) === site)) return null;

  const orig = emailAddresses(unfold(senders[0].line, 'x-anonaddy-original-sender'));
  if (orig.length !== 1) return null;
  const od = domainOf(orig[0]);
  const fwd = results(unfold(fwdAuth[0].line, 'x-anonaddy-authentication-results'));
  const aligned = fwd.some(r => r.method === 'dkim' && r.result === 'pass'
    && r.domains.some(x => x.includes('.') && (od === x || od.endsWith(`.${x}`))));
  return aligned ? orig[0] : null;
}
