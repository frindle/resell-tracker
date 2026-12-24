// CardCenter reports a problem with a submitted card and wants a card image and a proof of purchase on the card itself. The mail
// import hands those mails over here: both go onto the card in full, and the digest gets a line while the card is still reported.
// Never log or store a code, a PIN, bytes or CardCenter's answer (its card record holds the code).
import { uploadCommentFile, getCardIssue, cardFilesPath, type CcAuth } from './cardcenter.ts';
import { last4, type ImageDeps } from './cardcenterImages.ts';
import type { ActionNeededEmail } from './emailAutoImportPlan.ts';

export const CARD_ISSUES_KEY = 'cc_card_issues';
const KEEP = 50;
/** One per import run, so about an hour. */
const MAX_TRIES = 12;
/** The digest line stops after this, in case CardCenter never clears the status. */
const SHOW_MS = 3 * 86_400_000;
const OURS = /^(card|receipt)-\d+\.jpg$/;

type Entry = { mail: string; cc: string; orderId: number; at: string; left: number; reported: boolean; files: number };

export type IssueDeps = Pick<ImageDeps, 'getSetting' | 'loadCards' | 'readPhoto' | 'toJpeg'> & {
  upsertSetting(userId: number, key: string, value: string): Promise<unknown>;
  /** The user's own card with this CardCenter id. */
  findCard(userId: number, ccCardId: string): Promise<{ id: number; orderId: number } | null>;
};

async function defaultDeps(): Promise<IssueDeps> {
  return (await import('./cardcenterImagesDeps.ts')).issueDeps;
}

async function entriesOf(userId: number, d: IssueDeps): Promise<Entry[]> {
  try { return JSON.parse((await d.getSetting(userId, CARD_ISSUES_KEY))?.value ?? '[]') as Entry[]; } catch { return []; }
}

async function authOf(userId: number, d: IssueDeps): Promise<CcAuth | null> {
  const [email, password] = [(await d.getSetting(userId, 'cc_email'))?.value, (await d.getSetting(userId, 'cc_password'))?.value];
  return email && password ? { userId, email, password } : null;
}

async function answer(userId: number, mail: string, cc: string, d: IssueDeps): Promise<void> {
  const list = await entriesOf(userId, d);
  const old = list.find(e => e.mail === mail);
  if (old && old.left <= 0) return;
  const card = await d.findCard(userId, cc);
  const auth = card && await authOf(userId, d);
  if (!card || !auth) return;
  const entry: Entry = old ?? { mail, cc, orderId: card.orderId, at: new Date().toISOString(), left: MAX_TRIES, reported: false, files: 0 };
  entry.left--;
  try {
    const { reported, files, code } = await getCardIssue(auth, cc);
    entry.reported = reported;
    entry.files = files.length;
    let failed = 0;
    // A file that is not ours: a person already answered on the card.
    if (reported && files.every(f => OURS.test(f)) && (await d.getSetting(userId, 'cc_send_images'))?.value === 'true') {
      const [c] = await d.loadCards(userId, [card.id]);
      // The stored CardCenter id can come from a merchant and value guess.
      if (!c || last4(c.cardNumber).toLowerCase() !== last4(code).toLowerCase()) throw new Error('the card at CardCenter does not end like ours');
      const all = [...c.photos.map(p => ({ p, filename: `card-${p.id}.jpg` })), ...(c.receipts ?? []).map(p => ({ p, filename: `receipt-${p.id}.jpg` }))];
      for (const { p, filename } of all.filter(f => !files.includes(f.filename))) {
        try {
          await uploadCommentFile(auth, { bytes: await d.toJpeg(await d.readPhoto(p), p.mimeType, p.rotation), filename, mimeType: 'image/jpeg' }, cardFilesPath(cc));
          entry.files++;
        } catch { failed++; }
      }
    }
    if (failed) throw new Error(`${failed} file(s) not attached`);
    // Nothing on the card yet: its photo or receipt may still be read and linked.
    if (!reported || entry.files) entry.left = 0;
    console.log(`[card-issue] order #${card.orderId}: reported=${reported} files=${entry.files}`);
  } finally {
    await d.upsertSetting(userId, CARD_ISSUES_KEY, JSON.stringify([...list.filter(e => e.mail !== mail), entry].slice(-KEEP)));
  }
}

/** Each mail is handled once; a failed one is tried again on the next import runs, MAX_TRIES in all. */
export async function answerCardIssues(asks: readonly ActionNeededEmail[], deps?: IssueDeps): Promise<void> {
  for (const a of asks) {
    if (a.userId == null || !a.ccCardId) continue;
    try { await answer(a.userId, a.id, a.ccCardId, deps ?? await defaultDeps()); }
    catch (e) { console.error('[card-issue] failed:', String(e).slice(0, 160)); }
  }
}

/** Cards CardCenter still has reported, for the digest. When CardCenter can't be asked, the last known state counts. */
export async function openCardIssues(userId: number, now: Date, deps?: IssueDeps): Promise<{ orderId: number; files: number }[]> {
  const d = deps ?? await defaultDeps();
  const recent = new Map((await entriesOf(userId, d)).filter(e => now.getTime() - Date.parse(e.at) < SHOW_MS).map(e => [e.cc, e]));
  const auth = recent.size ? await authOf(userId, d) : null;
  const out: { orderId: number; files: number }[] = [];
  for (const e of recent.values()) {
    const live = auth && await getCardIssue(auth, e.cc).catch(() => null);
    if (live ? live.reported : e.reported) out.push({ orderId: e.orderId, files: live ? live.files.length : e.files });
  }
  return out;
}
