// Atomic claim on gift cards before a CardCenter reservation is made. An auto
// and a manual waitlist run can target the same card at once; reading "is it
// submitted?" and writing later lets both reserve it. Each card is claimed with
// ONE conditional update (submitted-null AND reservation-null), so only one
// caller can win a given card. The claim marker is ccReservationId = 0, which
// the real reservation id replaces on success and which is released otherwise.

export const CLAIM_MARKER = 0;

export type ClaimDeps = {
  /** One conditional update; true only when this call changed the row. */
  tryClaim: (id: number) => Promise<boolean>;
};

export async function claimCards(ids: number[], deps: ClaimDeps): Promise<{ claimed: number[]; skipped: number[] }> {
  const claimed: number[] = [];
  const skipped: number[] = [];
  for (const id of ids) {
    if (await deps.tryClaim(id)) claimed.push(id);
    else skipped.push(id);
  }
  return { claimed, skipped };
}
