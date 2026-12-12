// One rule for both the auto release and the audit checks: BG credits a deal's shipped units to its oldest open commitment, so units
// it credited on a deal count against our linked orders only up to the linked units that have tracking (BG only credits shipped units).
export const creditOnTracked = (credited: number, linkedTracked: number): number => Math.max(0, Math.min(credited, linkedTracked));
