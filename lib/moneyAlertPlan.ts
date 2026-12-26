// What to say about the money missing list, and when. Pure: lib/moneyAlerts.ts loads, sends and remembers.
//
// - The first time a channel works, the whole backlog is one summary. After that, new items go out as one message a day at most.
// - An item is told once. It is told a second time only as its claim deadline comes near, and as part of the weekly total.
// - Text: tracker order ids (#12), the group's name, the reason and the amount, as the other pushes. Never an order number, a
//   tracking number, an address or a person's name. The daily email gets counts only (lib/digestPrivate.ts refuses more).

import { REASON_LABEL, moneyReport, usd, type MoneyItem } from './moneyMissing.ts';
import { fitDigestLines, PUSHOVER_MAX_MESSAGE } from './deadlineRemindersCore.ts';
import { la, shiftDay } from './laDay.ts';

/** Money messages go out in LA daytime only: nothing here is worth waking anyone. */
export const SEND_FROM_HOUR = 9;
export const SEND_UNTIL_HOUR = 21;
/** The urgent message goes out this many days before the claim deadline. */
export const URGENT_DAYS = 3;
const MAX_LISTED = 8;

export type ToldRow = { toldAt: Date | null; urgentToldAt: Date | null };
export type MoneyMessage = { title: string; text: string; priority: 0 | 1; keys: string[] };
export type PlanInput = {
  /** Open items: closed ones already left out. */
  items: readonly MoneyItem[];
  told: ReadonlyMap<string, ToldRow>;
  /** The backlog summary went out. */
  firstDone: boolean;
  /** LA day the last new-items message went out, and the Monday of the last weekly total. */
  sentOn: string | null;
  weekOf: string | null;
  now: Date;
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const dayNo = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
const shortDay = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;

/** The Monday of the LA week `now` is in. */
export function mondayOf(now: Date): string {
  const day = la(now).day;
  return shiftDay(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
}

export const daysToDeadline = (i: Pick<MoneyItem, 'deadline'>, now: Date): number | null => (i.deadline ? dayNo(i.deadline) - dayNo(la(now).day) : null);
export const isUrgent = (i: Pick<MoneyItem, 'deadline'>, now: Date) => { const d = daysToDeadline(i, now); return d != null && d >= 0 && d <= URGENT_DAYS; };
export const inSendHours = (now: Date) => { const h = la(now).hour; return h >= SEND_FROM_HOUR && h < SEND_UNTIL_HOUR; };

function amountText(cents: number, unknown: number): string {
  return `${usd(cents)}${unknown ? ` plus ${unknown} with no amount` : ''}`;
}
function itemLine(i: MoneyItem): string {
  return `${i.orderId != null ? `#${i.orderId} ` : ''}${i.group.slice(0, 30)}: ${REASON_LABEL[i.reason].toLowerCase()}, ${i.amountCents == null ? 'amount unknown' : usd(i.amountCents)}${i.deadline ? `, claim by about ${shortDay(i.deadline)}` : ''}`;
}
function listText(items: readonly MoneyItem[], tail: string): string {
  const shown = items.slice(0, MAX_LISTED).map(i => ({ text: itemLine(i), weight: 1 }));
  return `${fitDigestLines(shown, PUSHOVER_MAX_MESSAGE - tail.length - 1, items.length - shown.length)}\n${tail}`;
}
function totalsText(items: readonly MoneyItem[], head: string): string {
  const r = moneyReport(items);
  return [head, ...r.byReason.map(x => `${x.label}: ${x.total.count}, ${amountText(x.total.cents, x.total.unknown)}`), 'Open Money missing in the tracker.'].join('\n').slice(0, PUSHOVER_MAX_MESSAGE);
}

export type MoneyPlan = { urgent: MoneyMessage | null; fresh: MoneyMessage | null; weekly: MoneyMessage | null };

export function planMoneyMessages(p: PlanInput): MoneyPlan {
  const none: MoneyPlan = { urgent: null, fresh: null, weekly: null };
  if (!inSendHours(p.now) || !p.items.length) return none;
  const today = la(p.now).day, r = moneyReport(p.items);
  const urgent = p.items.filter(i => isUrgent(i, p.now) && !p.told.get(i.key)?.urgentToldAt)
    .sort((a, b) => a.deadline!.localeCompare(b.deadline!) || (b.amountCents ?? 0) - (a.amountCents ?? 0));
  const urgentKeys = new Set(urgent.map(i => i.key));
  // An item the urgent message names is told by it. The first summary still counts everything.
  const fresh = p.items.filter(i => !p.told.get(i.key)?.toldAt && (!p.firstDone || !urgentKeys.has(i.key)));
  const sum = (list: readonly MoneyItem[]) => { const t = moneyReport(list).total; return amountText(t.cents, t.unknown); };
  const plan: MoneyPlan = { ...none };
  if (urgent.length) {
    plan.urgent = { title: `Claim window closing: ${plural(urgent.length, 'item')}, ${sum(urgent)}`, text: listText(urgent, 'The claim day is an estimate. Open Money missing in the tracker.'), priority: 1, keys: urgent.map(i => i.key) };
  }
  if (fresh.length && !p.firstDone) {
    plan.fresh = { title: `Money missing: ${sum(p.items)}`, priority: 0, keys: fresh.map(i => i.key),
      text: totalsText(p.items, `First check of every order: ${plural(p.items.length, 'item')} still owed, the oldest ${r.oldestDays} days.`) };
  } else if (fresh.length && p.sentOn !== today) {
    plan.fresh = { title: `Money missing: ${fresh.length} new, ${sum(fresh)}`, priority: 0, keys: fresh.map(i => i.key), text: listText(fresh, `Still owed in all: ${amountText(r.total.cents, r.total.unknown)}.`) };
  }
  if (p.firstDone && (p.weekOf ?? '') < mondayOf(p.now)) {
    plan.weekly = { title: `Still owed: ${amountText(r.total.cents, r.total.unknown)}`, priority: 0, keys: [], text: totalsText(p.items, `Weekly total: ${plural(p.items.length, 'item')}, the oldest ${r.oldestDays} days.`) };
  }
  return plan;
}

/**
 * The same news for the daily email, used only while Pushover does not work. Counts only. `fresh` are the items this day's email
 * is the first to tell about; the total is added on Mondays (`day` is the LA day the email covers).
 */
export function moneyDigestLines(items: readonly MoneyItem[], fresh: readonly MoneyItem[], day: string, now: Date): string[] {
  const out: string[] = [];
  if (fresh.length) {
    const soon = fresh.filter(i => isUrgent(i, now)).length;
    out.push(`ALERT Money missing: ${plural(fresh.length, 'new item')}${soon ? `, ${soon} with the claim window closing in ${URGENT_DAYS} days or less` : ''}. Phone alerts are not working; open Money missing in the tracker.`);
  }
  if (items.length && new Date(`${day}T12:00:00Z`).getUTCDay() === 1) out.push(`ALERT Money missing: ${plural(items.length, 'item')} still owed, the oldest ${moneyReport(items).oldestDays} days.`);
  return out;
}
