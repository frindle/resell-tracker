// CashStar Best Buy e-gift cards, read by the signed cashstarEgift plan (config/plans.json). Same shape as lib/amazonEgift.ts, which
// holds the shared handler: the command is FETCH_CASHSTAR_EGIFT and its payload IS the plan's inputs: { orderId, linkId, link, email? }.
// The link is a bearer secret: it lives in the payload only while the command is pending or running (the commands routes blank it
// afterwards), and no value here is logged, returned or put in an error text.

import { CASHSTAR_LINK_RE } from './cashstarGift.ts';
import type { EgiftKind } from './amazonEgift.ts';

export const FETCH_CASHSTAR_EGIFT = 'FETCH_CASHSTAR_EGIFT';
export const CASHSTAR_EGIFT_PLAN = 'cashstarEgift';
export const isCashstarEgiftLink = (link: string) => CASHSTAR_LINK_RE.test(link);
/** Passed to saveAmazonEgift / checkAmazonEgiftCommand so the one handler serves this plan. */
export const CASHSTAR_KIND: EgiftKind = { type: FETCH_CASHSTAR_EGIFT, linkRe: CASHSTAR_LINK_RE, tag: 'cashstar-egift', file: 'cashstar-egift' };

/** The command for one link. Key order is fixed (amazonEgiftLinkMarker and amazonEgiftPayloadPrefix find it by text). The email, when there is one, fills the page's e-gift security form. */
export function cashstarEgiftCommand(orderId: number, linkId: number, link: string, email?: string | null) {
  const ok = !!email && email.length <= 200 && PLAN_EMAIL_RE.test(email);
  return { type: FETCH_CASHSTAR_EGIFT, targetBrowser: 'chrome', payload: JSON.stringify({ orderId, linkId, link, ...(ok ? { email } : {}) }) };
}
/** The plan's email input (config/plans.json, type id: 200 characters at most). An address it would reject is left out, so the capture still runs. */
const PLAN_EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,190}$/;
/** Texts a command for this link carries, with its link (pending, running) or without it (finished: the routes scrub it). */
export const cashstarEgiftLinkMarkers = (linkId: number) => [`"linkId":${linkId},`, `"linkId":${linkId}}`];
