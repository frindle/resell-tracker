// BuyingGroup credits shipped units to a deal's OLDEST open commitment, whatever its price. An order planned against a
// pricier commitment of the same deal can therefore be filled on a cheaper one, and BG then pays the cheaper price.
// BG does not say which commitment filled which order, so it is worked out from the counters: a commitment BG recorded
// more delivered units on than our credited orders linked to it explain took units of an order linked elsewhere.
// Detect only, no fix. Pure, no I/O (lib/bgCheaperFillDb.ts loads the rows).

export type FillLink = { orderId: number; quantity: number; /** every shipment of the order has an in-balance receipt */ credited: boolean; creditedAt: Date | null };
export type FillCommitment = {
  id: number; dealId: string; count: number; fulfilled: number;
  /** price + commission per unit: what BG pays for a unit (lib/commitmentSalePrice.ts) */
  unitPay: number;
  createdAt: Date | null;
  links: FillLink[];
};
export type CheaperFill = { orderId: number; plannedCommitmentId: number; filledCommitmentId: number; units: number; plannedUnit: number; filledUnit: number; lower: number };

const CENT = 0.005;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Orders whose credited units were filled on a cheaper, older commitment of the same deal than the one they are linked to. */
export function cheaperFills(commitments: readonly FillCommitment[]): CheaperFill[] {
  const out = new Map<string, CheaperFill>();
  const byDeal = new Map<string, FillCommitment[]>();
  for (const c of commitments) byDeal.set(c.dealId, [...(byDeal.get(c.dealId) ?? []), c]);
  for (const deal of byDeal.values()) {
    if (deal.length < 2) continue;
    // delta > 0: BG filled more than our credited links explain; delta < 0: credited linked units were filled elsewhere.
    const delta = new Map(deal.map(c => [c.id, c.fulfilled - Math.min(c.count, c.links.reduce((s, l) => s + (l.credited ? l.quantity : 0), 0))]));
    const oldestFirst = (a: FillCommitment, b: FillCommitment) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id - b.id;
    for (const planned of [...deal].sort(oldestFirst)) {
      for (const filled of [...deal].sort(oldestFirst)) {
        const cheaper = planned.unitPay - filled.unitPay;
        const older = planned.createdAt == null || filled.createdAt == null || filled.createdAt <= planned.createdAt;
        let move = Math.min(-(delta.get(planned.id) ?? 0), delta.get(filled.id) ?? 0);
        if (planned.id === filled.id || cheaper <= CENT || !older || move <= 0) continue;
        delta.set(planned.id, delta.get(planned.id)! + move);
        delta.set(filled.id, delta.get(filled.id)! - move);
        // The latest credited links are the ones displaced.
        const links = planned.links.filter(l => l.credited).sort((a, b) => (b.creditedAt?.getTime() ?? 0) - (a.creditedAt?.getTime() ?? 0));
        for (const l of links) {
          if (move <= 0) break;
          const units = Math.min(l.quantity, move);
          move -= units;
          const key = `${l.orderId}:${planned.id}:${filled.id}`;
          const prev = out.get(key);
          const total = (prev?.units ?? 0) + units;
          out.set(key, { orderId: l.orderId, plannedCommitmentId: planned.id, filledCommitmentId: filled.id, units: total, plannedUnit: planned.unitPay, filledUnit: filled.unitPay, lower: round2(total * cheaper) });
        }
      }
    }
  }
  return [...out.values()].sort((a, b) => a.orderId - b.orderId);
}

/** "BG filled #12 on a $90.00 commitment, planned $100.00: payout $10.00 lower" (for the order page; the digest line carries no amounts). */
export function cheaperFillLine(orderLabel: string | number, f: CheaperFill): string {
  const d = (n: number) => `$${n.toFixed(2)}`;
  return `BG filled #${orderLabel} on a ${d(f.filledUnit)} commitment, planned ${d(f.plannedUnit)}: payout ${d(f.lower)} lower`;
}
