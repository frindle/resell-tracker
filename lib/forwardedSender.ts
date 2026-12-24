// Mail reaches the app through a forwarding service (addy.io style) that rewrites From. The forwarder's headers are
// only believed when the message came in through our own MX (first header is its Received line, and the topmost
// Authentication-Results is the MX's), the MX's DMARC verdict is for the From domain, that exact domain is listed in
// FORWARDER_FROM_DOMAINS, and the forwarder's own record shows the original sender's DKIM passed and dmarc=pass for the original sender's domain. No domain is
// hardcoded; an unset FORWARDER_FROM_DOMAINS trusts nothing.
import { emailAddresses } from './emailParse.ts';

export type HeaderLine = { key: string; line: string };

const domainOf = (addr: string): string => addr.slice(addr.lastIndexOf('@') + 1).toLowerCase();

// Unfold continuation lines and drop a leading "<key>:" field name (case-insensitive). The name is compared as a
// string, not built into a RegExp.
const FIELD_NAME = /^\s*([^\s:]+)\s*:/;
const unfold = (line: string, key: string): string => {
  const s = line.replace(/\r?\n[ \t]+/g, ' ');
  const m = FIELD_NAME.exec(s);
  return m && m[1].toLowerCase() === key.toLowerCase() ? s.slice(m[0].length) : s;
};

type Result = { method: string; result: string; domains: string[]; headerFrom: string | null };

const QUOTED_ADDRESS_RE = /"[\w.%+/=-]+@[\w.-]+"/y;

/**
 * Split an Authentication-Results value on ';' the RFC 8601 way: a ';' inside a quoted string or a (nested) comment
 * does not split. Comments are dropped; quoted strings are kept but their content is masked (so nothing inside can be
 * read as a method result or property). Null when a quote, comment, or angle bracket is unbalanced.
 */
function segments(value: string): string[] | null {
  const segs: string[] = [];
  let cur = '';
  let depth = 0;
  let angle = 0;
  let quoted = false;
  let commentQuote = false;
  let oddString = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) {
      if (/[\s;()]/.test(c)) oddString = true;
      if (c === '\\') { if (i + 1 >= value.length) return null; i++; cur += '__'; }
      else if (c === '"') { quoted = false; cur += c; }
      else cur += '_';
    } else if (depth > 0) {
      if (c === '\\') { if (i + 1 >= value.length) return null; i++; }
      else if (c === '"') {
        // A quote inside a comment is plain text to RFC 8601 but not to sloppy readers: only one around a plain address
        // (Walmart's bounce sender in the SPF comment) is accepted, anything else is refused.
        QUOTED_ADDRESS_RE.lastIndex = i;
        const quotedAddress = QUOTED_ADDRESS_RE.exec(value);
        if (!quotedAddress) return null;
        commentQuote = true;
        i += quotedAddress[0].length - 1;
      }
      else if (c === '(') depth++;
      else if (c === ')') depth--;
      if (depth === 0) cur += ' ';
    } else if (c === '"') { quoted = true; cur += c; }
    else if (c === '(') depth = 1;
    else if (c === ')') return null;
    else if (c === '<') { angle++; cur += c; }
    else if (c === '>') { if (--angle < 0) return null; cur += c; }
    else if (c === ';') { segs.push(cur); cur = ''; }
    else cur += c;
  }
  if (quoted || depth > 0 || angle !== 0) return null;
  // A forwarder that copies a raw quote out of the bounce address lets the sender close the comment early and forge
  // results; the leftover then sits in a later quoted string as spaces or punctuation.
  if (commentQuote && oddString) return null;
  segs.push(cur);
  return segs;
}

/** The authserv-id and method results of one Authentication-Results value; null when it is malformed. */
function parseAuth(value: string): { id: string; results: Result[] } | null {
  const segs = segments(value);
  if (!segs) return null;
  const out: Result[] = [];
  for (const seg of segs.slice(1)) {
    const m = /^\s*([a-z0-9-]+)\s*=\s*([a-z]+)/i.exec(seg);
    if (!m) continue;
    const domains: string[] = [];
    let headerFrom: string | null = null;
    for (const t of seg.matchAll(/(?:^|\s)header\.(d|i|from)\s*=\s*"?([^\s";]+)/gi)) {
      const v = t[2].toLowerCase();
      if (t[1].toLowerCase() === 'from') headerFrom = v.slice(v.lastIndexOf('@') + 1);
      else domains.push(v.slice(v.lastIndexOf('@') + 1));
    }
    // The form "dkim=pass user@domain header.s=...".
    for (const t of seg.matchAll(/(?:^|\s)<?([^\s<>@=;"]+@[^\s<>;"]+)>?(?=\s|$)/g)) domains.push(domainOf(t[1]));
    out.push({ method: m[1].toLowerCase(), result: m[2].toLowerCase(), domains, headerFrom });
  }
  return { id: (segs[0] ?? '').trim().toLowerCase(), results: out };
}

/** True when the method has at least one result, every result of it is "pass", and one of them satisfies `ok`. */
function methodPasses(rs: readonly Result[], method: string, ok: (r: Result) => boolean): boolean {
  const mine = rs.filter(r => r.method === method);
  return mine.length > 0 && mine.every(r => r.result === 'pass') && mine.some(ok);
}

/** Exactly one From header line: mailparser keeps the last one while DMARC may have judged another. */
const oneFrom = (hs: readonly HeaderLine[]): boolean => hs.filter(h => h.key.toLowerCase() === 'from').length === 1;
/** Exactly one dmarc result, and it passes `ok`. */
const soleDmarcPasses = (rs: readonly Result[], ok: (r: Result) => boolean): boolean =>
  rs.filter(r => r.method === 'dmarc').length === 1 && methodPasses(rs, 'dmarc', ok);

/**
 * The DMARC-authenticated header.from domain when the mail came through our own MX and the MX's topmost
 * Authentication-Results shows dmarc=pass for exactly the From header's domain; else null. Callers must base trust
 * on this domain only, never on an unwrapped or forwarded-block sender.
 */
export function directDmarcPass(input: { headers: readonly HeaderLine[]; from: readonly string[] | undefined }): string | null {
  const top = input.headers[0];
  if (!top || top.key.toLowerCase() !== 'received'
    || !/(?:^|\s)by\s+cloudflare-email\.net(?=[\s;]|$)/i.test(unfold(top.line, 'received'))) return null;
  if (!oneFrom(input.headers)) return null;
  const first = input.headers.findIndex(h => h.key.toLowerCase() === 'authentication-results');
  if (first < 0) return null;
  const fromAddrs = (input.from ?? []).map(a => a.toLowerCase()).filter(a => a.includes('@'));
  if (fromAddrs.length !== 1) return null;
  const d = domainOf(fromAddrs[0]);
  const mx = parseAuth(unfold(input.headers[first].line, 'authentication-results'));
  return mx && mx.id === MX_ID && soleDmarcPasses(mx.results, r => r.headerFrom === d) ? d : null;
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
  if (!oneFrom(input.headers)) return null;
  if (first < 0 || senders.length !== 1 || fwdAuth.length !== 1 || tos.length !== 1) return null;
  // A forwarder header above the MX's own was not added by a hop we trust.
  if (input.headers.some((h, i) => i < first && keyOf(h).startsWith('x-anonaddy-'))) return null;

  const fromAddrs = (input.from ?? []).map(a => a.toLowerCase()).filter(a => a.includes('@'));
  if (fromAddrs.length !== 1) return null;
  const d = domainOf(fromAddrs[0]);
  if (!allowed.has(d)) return null;

  // Only the topmost Authentication-Results, and only when the MX itself wrote it.
  const mx = parseAuth(unfold(input.headers[first].line, 'authentication-results'));
  if (!mx || mx.id !== MX_ID) return null;
  if (!methodPasses(mx.results, 'dkim', r => r.domains.includes(d))
    || !soleDmarcPasses(mx.results, r => r.headerFrom === d)) return null;

  const orig = emailAddresses(unfold(senders[0].line, 'x-anonaddy-original-sender'));
  const origTo = emailAddresses(unfold(tos[0].line, 'x-anonaddy-original-to'));
  if (orig.length !== 1 || origTo.length !== 1) return null;
  const od = domainOf(orig[0]);
  const fwd = parseAuth(unfold(fwdAuth[0].line, 'x-anonaddy-authentication-results'));
  if (!fwd) return null;
  // Relaxed alignment: the DKIM domain may be the sender's domain, a parent of it, or a subdomain of it (a store signing from a mail subdomain).
  const aligned = methodPasses(fwd.results, 'dkim',
    r => r.domains.some(x => x.includes('.') && (od === x || od.endsWith(`.${x}`) || (od.includes('.') && x.endsWith(`.${od}`)))))
    && soleDmarcPasses(fwd.results, r => r.headerFrom === od);
  return aligned ? { originalSender: orig[0], originalTo: origTo[0] } : null;
}

/** directDmarcPass for a parsed message. */
export function directDmarcPassFromParsed(
  parsed: { headerLines?: readonly HeaderLine[]; from?: { value: readonly { address?: string }[] } },
): string | null {
  return directDmarcPass({
    headers: (parsed.headerLines ?? []).map(h => ({ key: h.key, line: h.line })),
    from: parsed.from?.value.map(v => v.address ?? ''),
  });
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
