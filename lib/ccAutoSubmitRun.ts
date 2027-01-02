import { prisma, getSetting } from '@/lib/db';
import { ccApiFetch } from '@/lib/cardcenter';
import { fulfillReservation, type FulfillReply } from '@/lib/ccFulfill';
import { isReviewCard } from '@/lib/giftCardReview';
import { sendPushover } from '@/lib/pushover';
import { withKeyedLock } from '@/lib/keyedLock';
import { gated } from '@/lib/primaryFlag';
import {
  AUTO_SUBMIT_KEY, decideSubmit, isCc, parseCcRes, planLink, resState, sameBrand,
  type CcRes, type Candidate,
} from '@/lib/ccAutoSubmitPlan';

// Submits an order's gift cards to CardCenter by itself once a reservation that was PENDING when first seen is approved at
// the same rate. Rules live in lib/ccAutoSubmitPlan.ts; this file is the I/O. Only for users who switched
// `cc_auto_submit_enabled` on. Logs: ids, counts and fixed reason codes only, never a code, PIN, email or reply body.
//
// Never twice: a row leaves `waiting` with ONE conditional update before any call that submits. After that nothing here
// sets it back; an error or timeout leaves it `held` and alerts the owner to check CardCenter by hand.

const RUN_MS = 30 * 60 * 1000;
const BOOT_DELAY_MS = 5 * 60 * 1000;
const STUCK_MS = 15 * 60 * 1000;

export type Deps = {
  /** Every reservation of the user, raw as CardCenter sends them. Throws on a failed call. */
  list: (userId: number) => Promise<unknown[]>;
  /** One reservation, raw; null when CardCenter says it does not exist. Throws on a failed call. */
  get: (userId: number, reservationId: number) => Promise<unknown | null>;
  submit: (userId: number, reservationId: number, cardIds: number[], rate: number) => Promise<FulfillReply>;
  alert: (userId: number, text: string) => Promise<void>;
};

async function creds(userId: number) {
  const [e, p] = await Promise.all([getSetting(userId, 'cc_email'), getSetting(userId, 'cc_password')]);
  if (!e?.value || !p?.value) throw new Error('credentials_missing');
  return { e: e.value, p: p.value };
}

export const realDeps: Deps = {
  async list(userId) {
    const { e, p } = await creds(userId);
    const res = await ccApiFetch(userId, e, p, '/Api/Reservations');
    if (!res.ok) throw new Error(`list_${res.status}`);
    const raw = await res.json() as { items?: unknown[] } | unknown[];
    return Array.isArray(raw) ? raw : raw.items ?? [];
  },
  async get(userId, id) {
    const { e, p } = await creds(userId);
    const res = await ccApiFetch(userId, e, p, `/Api/Reservations/${id}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`get_${res.status}`);
    return res.json();
  },
  submit: (userId, id, cardIds, rate) => fulfillReservation(userId, id, cardIds, rate),
  async alert(userId, text) {
    const [k, t] = await Promise.all([getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token')]);
    if (!k?.value || !t?.value) { console.error(`[cc-auto-submit] alert not sent (no Pushover): ${text}`); return; }
    await sendPushover(k.value, t.value, text, 'CardCenter auto-submit', { priority: 1 });
  },
};

const log = (msg: string) => console.log(`[cc-auto-submit] ${msg}`);

/** Sends an alert once per code per row. */
async function alertOnce(userId: number, id: number, reservationId: number, code: string, text: string, d: Deps): Promise<void> {
  const won = await prisma.ccPlannedSubmission.updateMany({ where: { id, OR: [{ alerted: null }, { alerted: { not: code } }] }, data: { alerted: code } });
  if (won.count !== 1) return;
  log(`alert ${code} reservation ${reservationId}`);
  await d.alert(userId, `Reservation ${reservationId}: ${text}`).catch(() => log(`alert failed reservation ${reservationId}`));
}

const CHECK = 'Check CardCenter by hand before doing anything else.';

// ---------------------------------------------------------------- recording and linking

async function record(userId: number, list: unknown[], d: Deps): Promise<Map<number, CcRes>> {
  const byId = new Map<number, CcRes>();
  const ids: number[] = [];
  for (const raw of list) {
    const id = (raw as { id?: unknown })?.id;
    const res = parseCcRes(raw);
    if (typeof id !== 'number' || !res) continue;
    byId.set(id, res);
    ids.push(id);
  }
  const known = new Set((await prisma.ccPlannedSubmission.findMany({ where: { reservationId: { in: ids } }, select: { reservationId: true } })).map(r => r.reservationId));
  for (const id of ids) {
    const res = byId.get(id)!;
    // Already approved (or over) the first time it is seen: never recorded as pending, so no agreed rate. Ignored.
    if (known.has(id) || resState(res) !== 'pending') continue;
    const readable = res.rate != null && res.quantity != null && res.quantity > 0;
    const row = await prisma.ccPlannedSubmission.create({
      data: {
        userId, reservationId: id, quantity: res.quantity ?? 0, rate: res.rate, brand: res.brand, value: res.value,
        status: readable ? 'unlinked' : 'held', reason: readable ? null : res.rate == null ? 'rate_unreadable' : 'quantity_unreadable',
      },
    }).catch(() => null); // unique reservationId: another row won
    if (row && !readable) await alertOnce(userId, row.id, id, row.reason!, `recorded without a readable ${row.reason === 'rate_unreadable' ? 'rate' : 'quantity'}, so it will not be submitted automatically.`, d);
    if (row) log(`recorded reservation ${id} ${row.status}`);
  }
  return byId;
}

async function candidates(userId: number, brand: string, value: number): Promise<Candidate[]> {
  const linked = new Set((await prisma.ccPlannedCard.findMany({ select: { cardId: true } })).map(x => x.cardId));
  const rows = await prisma.giftCard.findMany({
    where: { ccSubmittedAt: null, ccReservationId: null, order: { userId, locked: false, cancelled: false } },
    select: { id: true, orderId: true, merchant: true, value: true, codeSource: true, order: { select: { buyer: { select: { name: true } } } } },
  });
  return rows
    .filter(c => !linked.has(c.id) && !isReviewCard(c) && isCc(c.order.buyer?.name ?? null) && sameBrand(c.merchant, brand) && Math.abs(c.value - value) <= 0.01)
    .map(c => ({ id: c.id, orderId: c.orderId }));
}

/** unlinked -> waiting plus its cards in ONE transaction; a card another plan already holds (unique cardId) rolls it all back. */
async function linkNow(rowId: number, orderId: number, cardIds: number[], source: 'auto' | 'button'): Promise<boolean> {
  try {
    await prisma.$transaction(async tx => {
      const won = await tx.ccPlannedSubmission.updateMany({ where: { id: rowId, status: 'unlinked' }, data: { status: 'waiting', orderId, source } });
      if (won.count !== 1) throw new Error('not_unlinked');
      await tx.ccPlannedCard.createMany({ data: cardIds.map(cardId => ({ cardId, plannedId: rowId })) });
    });
    return true;
  } catch { return false; }
}

async function linkPass(userId: number, byId: Map<number, CcRes>, d: Deps): Promise<void> {
  const rows = await prisma.ccPlannedSubmission.findMany({ where: { userId, status: 'unlinked' }, orderBy: { id: 'asc' } });
  for (const row of rows) {
    const res = byId.get(row.reservationId);
    if (!res) continue; // not in this listing: look again next time
    const st = resState(res);
    if (st === 'final') {
      await prisma.ccPlannedSubmission.updateMany({ where: { id: row.id, status: 'unlinked' }, data: { status: 'cancelled', reason: res.expired ? 'reservation_expired' : 'reservation_closed' } });
      log(`reservation ${row.reservationId} over before any cards`);
      continue;
    }
    const plan = planLink(row.quantity, await candidates(userId, row.brand, row.value));
    if (plan.kind === 'link') {
      if (await linkNow(row.id, plan.orderId, plan.cardIds, 'auto')) log(`linked reservation ${row.reservationId} order ${plan.orderId} cards ${plan.cardIds.length}`);
    } else if (plan.kind === 'short') {
      if (st === 'approved') await alertOnce(userId, row.id, row.reservationId, 'approved_short', 'approved but the order page does not have all its cards yet. Add them; it keeps looking until the reservation expires.', d);
    } else {
      await alertOnce(userId, row.id, row.reservationId, plan.reason, plan.reason === 'orders_span' ? 'the cards are on several orders. Open the right order and link them with the button.' : 'more than one order could take it. Open the right order and link it with the button.', d);
    }
  }
}

// ---------------------------------------------------------------- submitting

async function finish(row: { id: number; userId: number; reservationId: number }, from: string, status: 'held' | 'submitted', reason: string | null, dropLinks: boolean): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const won = await tx.ccPlannedSubmission.updateMany({ where: { id: row.id, status: from }, data: { status, reason, ...(status === 'submitted' ? { submittedAt: new Date() } : {}) } });
    if (won.count === 1 && dropLinks) await tx.ccPlannedCard.deleteMany({ where: { plannedId: row.id } });
    return won.count === 1;
  });
}

export type RowResult = 'skipped' | 'waiting' | 'held' | 'submitted';

export async function runRow(id: number, d: Deps): Promise<RowResult> {
  const row = await prisma.ccPlannedSubmission.findUnique({ where: { id }, include: { cards: true } });
  if (!row || row.status !== 'waiting' || row.orderId == null) return 'skipped';
  const uid = row.userId;
  let raw: unknown | null;
  try { raw = await d.get(uid, row.reservationId); } catch { log(`reservation ${row.reservationId} not readable now, keeping waiting`); return 'waiting'; }
  const cardIds = row.cards.map(c => c.cardId);
  const [cards, order] = await Promise.all([
    prisma.giftCard.findMany({ where: { id: { in: cardIds }, orderId: row.orderId }, select: { id: true, orderId: true, cardNumber: true, ccSubmittedAt: true, codeSource: true, _count: { select: { photoLinks: true } } } }),
    prisma.order.findFirst({ where: { id: row.orderId, userId: uid }, select: { locked: true, cancelled: true, buyer: { select: { name: true } } } }),
  ]);
  const decision = decideSubmit({
    savedRate: row.rate, brand: row.brand, value: row.value, res: parseCcRes(raw),
    cards: cards.map(c => ({ id: c.id, orderId: c.orderId, submitted: !!c.ccSubmittedAt, review: isReviewCard(c), cardNumber: c.cardNumber, hasPhoto: c._count.photoLinks > 0 })),
    linkedCount: cardIds.length, orderId: row.orderId,
    order: order ? { locked: order.locked, cancelled: order.cancelled, buyerName: order.buyer?.name ?? null } : null,
  });
  if (decision.action === 'wait') return 'waiting';
  if (decision.action === 'done') {
    if (await finish(row, 'waiting', 'submitted', 'submitted_by_hand', false)) log(`reservation ${row.reservationId} was submitted by hand`);
    return 'submitted';
  }
  if (decision.action === 'hold') {
    if (await finish(row, 'waiting', 'held', decision.reason, true)) {
      log(`held reservation ${row.reservationId}: ${decision.reason}`);
      await alertOnce(uid, row.id, row.reservationId, decision.reason, `not submitted automatically (${decision.reason}). Its cards are free again.`, d);
    }
    return 'held';
  }

  // The one atomic step: only the caller that moves waiting -> submitting may submit.
  const claimed = await prisma.ccPlannedSubmission.updateMany({ where: { id, status: 'waiting' }, data: { status: 'submitting' } });
  if (claimed.count !== 1) return 'skipped';
  log(`submitting reservation ${row.reservationId} cards ${cardIds.length}`);

  let reply: FulfillReply;
  try { reply = await d.submit(uid, row.reservationId, cardIds, row.rate!); } catch {
    await finish(row, 'submitting', 'held', 'submit_unclear', false);
    await alertOnce(uid, row.id, row.reservationId, 'submit_unclear', `the submit failed part-way and may or may not have gone through. ${CHECK}`, d);
    return 'held';
  }
  const body = (reply.body ?? {}) as { error?: unknown; submitted?: unknown; images?: { disabled?: boolean; error?: string; failed?: unknown[]; skippedNoPhoto?: unknown[] } };
  if (reply.status === 409 && body.error === 'not_offered') {
    await finish(row, 'submitting', 'held', 'not_offered', true);
    await alertOnce(uid, row.id, row.reservationId, 'not_offered', 'not submitted: CardCenter did not offer this reservation at the agreed rate for these cards. They are free again.', d);
    return 'held';
  }
  if (reply.status !== 200) {
    await finish(row, 'submitting', 'held', 'submit_rejected', false);
    await alertOnce(uid, row.id, row.reservationId, 'submit_rejected', `CardCenter or the tracker refused the submit (HTTP ${reply.status}). ${CHECK}`, d);
    return 'held';
  }
  if (body.submitted !== cardIds.length) {
    await finish(row, 'submitting', 'held', 'partial_submit', false);
    await alertOnce(uid, row.id, row.reservationId, 'partial_submit', `${String(typeof body.submitted === 'number' ? body.submitted : '?')} of ${cardIds.length} cards were submitted. ${CHECK}`, d);
    return 'held';
  }
  const im = body.images;
  const imagesOk = !!im && !im.disabled && !im.error && !im.failed?.length && !im.skippedNoPhoto?.length;
  await finish(row, 'submitting', 'submitted', imagesOk ? null : 'images_incomplete', false);
  log(`submitted reservation ${row.reservationId} cards ${cardIds.length} images ${imagesOk ? 'ok' : 'incomplete'}`);
  if (!imagesOk) await alertOnce(uid, row.id, row.reservationId, 'images_incomplete', 'the cards were submitted but the pictures were not all sent. Send them from the order page.', d);
  return 'submitted';
}

async function stuckPass(userId: number, d: Deps): Promise<void> {
  const rows = await prisma.ccPlannedSubmission.findMany({ where: { userId, status: 'submitting', updatedAt: { lt: new Date(Date.now() - STUCK_MS) } } });
  for (const r of rows) await alertOnce(userId, r.id, r.reservationId, 'stuck', `a submit started and never finished. ${CHECK}`, d);
}

// ---------------------------------------------------------------- entry points

export async function runAutoSubmitForUser(userId: number, d: Deps = realDeps): Promise<void> {
  await withKeyedLock(`cc-auto-submit:${userId}`, async () => {
    if ((await getSetting(userId, AUTO_SUBMIT_KEY))?.value !== 'true') return;
    let byId: Map<number, CcRes> | null = null;
    try { byId = await record(userId, await d.list(userId), d); } catch (e) { log(`listing failed: ${String((e as Error)?.message).slice(0, 40)}`); }
    if (byId) await linkPass(userId, byId, d);
    for (const r of await prisma.ccPlannedSubmission.findMany({ where: { userId, status: 'waiting' }, select: { id: true }, orderBy: { id: 'asc' } })) {
      try { await runRow(r.id, d); } catch { log(`row ${r.id} failed`); }
    }
    await stuckPass(userId, d);
  });
}

/** The approval (or any status) mail only triggers the same check for the user that owns the reservation. */
export async function runAutoSubmitForReservation(reservationId: number, d: Deps = realDeps): Promise<void> {
  const row = await prisma.ccPlannedSubmission.findUnique({ where: { reservationId }, select: { userId: true } });
  if (row) await runAutoSubmitForUser(row.userId, d);
}

export async function runAutoSubmitForAllUsers(): Promise<void> {
  const rows = await prisma.setting.findMany({ where: { key: AUTO_SUBMIT_KEY, value: 'true' }, select: { userId: true } });
  for (const u of rows.map(r => r.userId).filter((x): x is number => x != null)) {
    try { await runAutoSubmitForUser(u); } catch { log(`user ${u} failed`); }
  }
}

export function startCcAutoSubmit(): void {
  const run = gated('cc-auto-submit', runAutoSubmitForAllUsers);
  const tick = () => { void run(); };
  setTimeout(() => { tick(); setInterval(tick, RUN_MS); }, BOOT_DELAY_MS);
}

// ---------------------------------------------------------------- the order-page button

export type ButtonResult = { ok: true; id: number; rate: number } | { ok: false; error: string };

/** Links an order's cards to a PENDING reservation at the rate it was pending at. A button link beats an automatic one. */
export async function linkByButton(userId: number, reservationId: number, cardIds: number[], d: Deps = realDeps): Promise<ButtonResult> {
  return withKeyedLock(`cc-auto-submit:${userId}`, async () => {
    const no = (error: string): ButtonResult => ({ ok: false, error });
    if ((await getSetting(userId, AUTO_SUBMIT_KEY))?.value !== 'true') return no('auto_submit_off');
    if (!cardIds.length) return no('no_cards');
    const cards = await prisma.giftCard.findMany({
      where: { id: { in: cardIds }, order: { userId } },
      select: { id: true, orderId: true, merchant: true, value: true, codeSource: true, ccSubmittedAt: true, order: { select: { locked: true, cancelled: true, buyer: { select: { name: true } } } } },
    });
    if (cards.length !== new Set(cardIds).size) return no('cards_not_found');
    if (new Set(cards.map(c => c.orderId)).size !== 1) return no('several_orders');
    if (cards.some(c => c.ccSubmittedAt)) return no('card_submitted');
    if (cards.some(isReviewCard)) return no('card_review');
    if (new Set(cards.map(c => c.merchant.trim().toLowerCase())).size !== 1 || new Set(cards.map(c => c.value)).size !== 1) return no('mixed_cards');
    const o = cards[0].order;
    if (o.locked || o.cancelled) return no('order_locked');
    if (!isCc(o.buyer?.name ?? null)) return no('buyer_not_cardcenter');

    let raw: unknown | null;
    try { raw = await d.get(userId, reservationId); } catch { return no('reservation_unreadable'); }
    const res = parseCcRes(raw);
    if (!res) return no('reservation_not_found');
    if (!sameBrand(res.brand, cards[0].merchant) || Math.abs(res.value - cards[0].value) > 0.01) return no('brand_value_mismatch');
    if (res.quantity == null || res.quantity < cards.length) return no('quantity_short');

    let row = await prisma.ccPlannedSubmission.findUnique({ where: { reservationId } });
    if (row && row.userId !== userId) return no('reservation_not_found');
    if (!row) {
      // Never seen pending: only a pending one may be linked (an approved one has no agreed rate).
      if (resState(res) !== 'pending') return no('not_pending');
      if (res.rate == null) return no('rate_unreadable');
      row = await prisma.ccPlannedSubmission.create({ data: { userId, reservationId, quantity: res.quantity, rate: res.rate, brand: res.brand, value: res.value, status: 'unlinked' } });
    }
    if (row.rate == null) return no('rate_unreadable');
    const orderId = cards[0].orderId;
    try {
      await prisma.$transaction(async tx => {
        const mine = await tx.ccPlannedSubmission.updateMany({ where: { id: row!.id, OR: [{ status: { in: ['unlinked', 'cancelled'] } }, { status: 'waiting', source: 'auto' }] }, data: { status: 'unlinked', source: 'button' } });
        if (mine.count !== 1) throw new Error('row_busy');
        await tx.ccPlannedCard.deleteMany({ where: { plannedId: row!.id } });
        // An automatic link on these cards gives way; anything else holding a card stops this link.
        const held = await tx.ccPlannedCard.findMany({ where: { cardId: { in: cardIds } }, include: { planned: true } });
        for (const h of held) {
          if (h.planned.status !== 'waiting' || h.planned.source !== 'auto') throw new Error('card_linked');
          await tx.ccPlannedCard.deleteMany({ where: { plannedId: h.plannedId } });
          await tx.ccPlannedSubmission.updateMany({ where: { id: h.plannedId, status: 'waiting' }, data: { status: 'unlinked' } });
        }
        await tx.ccPlannedSubmission.update({ where: { id: row!.id }, data: { status: 'waiting', orderId, quantity: res.quantity!, reason: null } });
        await tx.ccPlannedCard.createMany({ data: cardIds.map(cardId => ({ cardId, plannedId: row!.id })) });
      });
    } catch (e) {
      const m = String((e as Error)?.message);
      return no(m === 'row_busy' || m === 'card_linked' ? m : 'card_linked');
    }
    log(`button link reservation ${reservationId} cards ${cardIds.length}`);
    return { ok: true, id: row.id, rate: row.rate };
  });
}

/** Cancels a plan that has not started submitting; its cards are free again. */
export async function cancelPlan(userId: number, id: number): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const won = await tx.ccPlannedSubmission.updateMany({ where: { id, userId, status: { in: ['unlinked', 'waiting', 'held'] } }, data: { status: 'cancelled', reason: 'cancelled_by_owner' } });
    if (won.count === 1) await tx.ccPlannedCard.deleteMany({ where: { plannedId: id } });
    return won.count === 1;
  });
}
