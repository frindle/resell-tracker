// Certain bank links from Amazon "Your Payments" rows. Amazon's card descriptor carries no order number and one order
// can be split into several charges, so a bank row is linked only when it and one charge row fit each other alone:
// same card, same amount, posted 0-3 days after the Amazon charge. Anything else is left for the manual link UI.
// Pure; the database side is lib/books/bank/amazonCharges.ts.

export const PAYMENT_MAX_DAYS = 3;

export type ChargeIn = { id: number; orderNumber: string; chargedAt: string; amountCents: number; cardLast4: string; status: string };
/** A bank row that is still open. last4s: the last 4 digits the bank account (or its card) is known by. */
export type BankIn = { id: number; postedDate: string; amountCents: number; last4s: readonly string[] };
export type PaymentLink = { chargeId: number; txnId: number; orderNumber: string };

const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

export function chargeFitsBank(c: ChargeIn, t: BankIn): boolean {
  if (c.status !== 'charged' || t.amountCents >= 0 || -t.amountCents !== c.amountCents) return false;
  if (!t.last4s.includes(c.cardLast4)) return false;
  const d = days(c.chargedAt, t.postedDate);
  return d >= 0 && d <= PAYMENT_MAX_DAYS;
}

export function matchAmazonCharges(charges: readonly ChargeIn[], bank: readonly BankIn[]): PaymentLink[] {
  const byCharge = new Map<number, number[]>(), byBank = new Map<number, number[]>();
  for (const c of charges) for (const t of bank) {
    if (!chargeFitsBank(c, t)) continue;
    (byCharge.get(c.id) ?? byCharge.set(c.id, []).get(c.id)!).push(t.id);
    (byBank.get(t.id) ?? byBank.set(t.id, []).get(t.id)!).push(c.id);
  }
  const out: PaymentLink[] = [];
  for (const c of charges) {
    const ts = byCharge.get(c.id);
    if (ts?.length !== 1 || byBank.get(ts[0])?.length !== 1) continue;
    out.push({ chargeId: c.id, txnId: ts[0], orderNumber: c.orderNumber });
  }
  return out;
}
