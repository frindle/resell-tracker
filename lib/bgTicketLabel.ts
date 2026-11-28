// Posting a saved return-label PDF to the order's Buying Group support ticket. Pure: no imports, no I/O, unit
// tested. The reads, the disk and the posting are lib/bgTicketLabelRun.ts.

export type LabelSubmitMode = 'off' | 'shadow' | 'on';

/** BG_TICKET_LABEL_SUBMIT: anything but `shadow` or `on` (unset included) is off. */
export function labelSubmitMode(raw: string | undefined | null): LabelSubmitMode {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'shadow' || v === 'on' ? v : 'off';
}

export type SkipReason =
  | 'ticket-id-not-key' | 'no-label' | 'several-labels'
  | 'file-missing' | 'file-too-large' | 'not-pdf' | 'already-posted';

export type LabelAttachment = { id: number; filename: string; mimeType: string; sourceKey: string | null; contentSha256: string | null };
export type LabelCandidate = { returnId: number; orderId: number; supportId: string | null; attachments: readonly LabelAttachment[] };

export const MAX_LABEL_BYTES = 10 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** BG's ticket keys are uuids; a "T-<digits>" number is not a key and nothing is sent for it. */
export const isTicketKey = (s: string | null | undefined): boolean => UUID.test(String(s ?? '').trim());

// `return-label:` (Amazon, by return id) and `email-label:` (Walmart, lib/walmartLabelPdf.ts labelSourceKey).
const LABEL_KEY_PREFIXES = ['return-label:', 'email-label:'] as const;
export const isLabelSourceKey = (k: string | null | undefined): boolean =>
  !!k && LABEL_KEY_PREFIXES.some(p => k.startsWith(p));
export const isLabelAttachment = (a: { mimeType: string; sourceKey: string | null }): boolean =>
  a.mimeType.toLowerCase() === 'application/pdf' && isLabelSourceKey(a.sourceKey);

/** The first 10 hex chars of the PDF's sha256: the marker that tells BG's chat this label is already there. */
export const labelRef = (sha256Hex: string): string => sha256Hex.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 10);

/** The chat message of every post; the ref in it is how a later run finds the post again. */
export const labelMessage = (ref: string): string => `Return label attached (ref ${ref})`;

/** True when any chat message already carries this ref. */
export function chatHasRef(messages: readonly { chat_message?: unknown }[], ref: string): boolean {
  if (!ref) return false;
  const needle = `(ref ${ref})`;
  return messages.some(m => typeof m.chat_message === 'string' && m.chat_message.includes(needle));
}

export type Plan =
  | { kind: 'skip'; reason: SkipReason }
  | { kind: 'consider'; attachment: LabelAttachment };

/** What to do with one return before any file or ticket is read. */
export function planLabel(c: LabelCandidate): Plan {
  if (!isTicketKey(c.supportId)) return { kind: 'skip', reason: 'ticket-id-not-key' };
  const labels = c.attachments.filter(isLabelAttachment);
  if (labels.length === 0) return { kind: 'skip', reason: 'no-label' };
  if (labels.length > 1) return { kind: 'skip', reason: 'several-labels' };
  return { kind: 'consider', attachment: labels[0] };
}

/** Why bytes are not sent, or null. */
export function pdfProblem(buf: Buffer | null): 'file-missing' | 'file-too-large' | 'not-pdf' | null {
  if (!buf || buf.length === 0) return 'file-missing';
  if (buf.length > MAX_LABEL_BYTES) return 'file-too-large';
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return 'not-pdf';
  return null;
}

export const labelUploadName = (orderId: number): string => `return-label-${orderId}.pdf`;

/** The multipart body of /ticket/save_message, as BG's web app sends it. */
export function buildLabelForm(ticket: string, orderId: number, ref: string, pdf: Uint8Array): FormData {
  const name = labelUploadName(orderId);
  const f = new FormData();
  f.set('ticket', ticket);
  f.set('chat_message', labelMessage(ref));
  f.set('chat_type', 'FILE');
  f.set('file_url', name);
  f.set('file_url_new', new Blob([pdf as BlobPart], { type: 'application/pdf' }), name);
  return f;
}
