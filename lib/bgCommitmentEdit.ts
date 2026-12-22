// BG's /commitment/edit_commitment, the way BG's own web app calls it: the body names the
// commitment by its record `key` (a uuid, not the "CM-" id) and carries the new `count`.
// An older body ({deal_key, item_key, quantity}) now gets HTTP 200 with
// {status: "FAIL", message: "NOT_ENOUGH_INFO"}, so only status "SUCCESS" means BG made the edit.
// BG's form allows any whole count from the fulfilled count up (0 voids an unfulfilled one),
// and only on an editable ACTIVE / PARTIALLY FULFILLED commitment.

export type EditableCommitment = {
  key?: unknown;
  status?: unknown;
  editable?: unknown;
  fulfilled?: unknown;
  deal?: { key?: unknown } | null;
  item?: { key?: unknown } | null;
};

const OPEN = new Set(['ACTIVE', 'PARTIALLY FULFILLED']);

export function editCommitmentBody(commitmentKey: string, count: number): { commitment_id: string; count: number } {
  return { commitment_id: commitmentKey, count };
}

/**
 * The same fields as a multipart form, which is how BG reads them: a JSON body gets
 * {status: "FAIL", message: "NOT_ENOUGH_INFO", payload: {POST: ["commitment_id"]}} even with commitment_id set,
 * because BG looks in the POST form fields (as for get_commitments, get_deals and the rest).
 */
export function editCommitmentForm(commitmentKey: string, count: number): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(editCommitmentBody(commitmentKey, count))) f.append(k, String(v));
  return f;
}

/** null when BG accepted the edit; otherwise a short error line (BG's status, message, missing fields). */
export function bgEditError(res: unknown): string | null {
  const r = (res && typeof res === 'object' ? res : {}) as { status?: unknown; message?: unknown; payload?: unknown };
  if (r.status === 'SUCCESS') return null;
  const status = typeof r.status === 'string' && r.status ? r.status : 'no status';
  const message = typeof r.message === 'string' && r.message ? `: ${r.message}` : '';
  const post = (r.payload && typeof r.payload === 'object' ? (r.payload as { POST?: unknown }).POST : null);
  const missing = Array.isArray(post) && post.length ? ` (needs ${post.map(String).join(', ')})` : '';
  return `BuyingGroup edit_commitment ${status}${message}${missing}`;
}

/** The one open commitment for that deal item, or why there isn't exactly one. */
export function pickCommitmentToEdit<T extends EditableCommitment>(list: readonly T[], dealKey: string, itemKey: string, complete = true): { rec: T } | { error: string } {
  // A partial list can hide a second open commitment for the item, so never pick from one.
  if (!complete) return { error: 'BG returned an incomplete commitment list; pass the commitment key' };
  const open = list.filter(c => c.deal?.key === dealKey && c.item?.key === itemKey && typeof c.status === 'string' && OPEN.has(c.status));
  if (!open.length) return { error: 'no active BG commitment for that deal item' };
  if (open.length > 1) return { error: `${open.length} active BG commitments for that deal item; pass the commitment key` };
  if (typeof open[0].key !== 'string' || !open[0].key) return { error: 'the BG commitment has no key' };
  return { rec: open[0] };
}

/** null when BG's own form would accept `count` for this commitment; otherwise why not. */
export function countProblem(rec: EditableCommitment, count: number): string | null {
  if (!Number.isInteger(count) || count < 0) return 'count must be a whole number, 0 or more';
  if (typeof rec.status !== 'string' || !OPEN.has(rec.status)) return `BG commitment is ${typeof rec.status === 'string' ? rec.status : 'in an unknown state'}`;
  if (rec.editable !== true) return 'BG says this commitment is not editable';
  const fulfilled = typeof rec.fulfilled === 'number' ? rec.fulfilled : Number(rec.fulfilled) || 0;
  if (count < fulfilled) return `count ${count} is below the ${fulfilled} unit(s) BG counts as fulfilled`;
  return null;
}
