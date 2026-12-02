import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prisma } from '@/lib/db';
import { sha256 } from '@/lib/walmartLabelPdf';
import { getTicketChat, saveTicketMessage } from '@/lib/buyinggroup';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome } from '@/lib/groupActionLabels';
import {
  labelSubmitMode, planLabel, pdfProblem, labelRef, chatHasRef, buildLabelForm, isLabelSourceKey,
  type LabelCandidate, type SkipReason,
} from '@/lib/bgTicketLabel';

// Posts the return-label PDF saved on an order to its BG support ticket (env BG_TICKET_LABEL_SUBMIT:
// off | shadow | on). shadow runs every read and logs what it would post. Dedupe is on BG's side: each post's
// message carries a ref of the PDF, and the ticket chat is read first. Logs are counts only.

const FILES_DIR = '/data/files';
const MAX_POSTS_PER_RUN = 3;
const CHAT_PAGES = 5;

async function loadCandidates(userId: number): Promise<LabelCandidate[]> {
  const rows = await prisma.orderReturn.findMany({
    where: { source: 'bg', groupStatus: 'TICKET', supportId: { not: null }, order: { userId } },
    select: {
      id: true, orderId: true, supportId: true,
      order: { select: { attachments: { where: { mimeType: 'application/pdf' }, select: { id: true, filename: true, mimeType: true, sourceKey: true, contentSha256: true } } } },
    },
    take: 200,
  });
  return rows.map(r => ({
    returnId: r.id, orderId: r.orderId, supportId: r.supportId,
    attachments: r.order.attachments.filter(a => isLabelSourceKey(a.sourceKey)),
  }));
}

/** Whether the ticket's chat (newest first, 10 a page, up to CHAT_PAGES pages) already holds this ref. */
async function chatHas(token: string, ticket: string, ref: string): Promise<boolean> {
  let last = '';
  for (let p = 0; p < CHAT_PAGES; p++) {
    const msgs = await getTicketChat(token, ticket, last);
    if (chatHasRef(msgs, ref)) return true;
    const key = msgs.length >= 10 ? msgs[msgs.length - 1]?.key : null;
    if (!key || key === last) return false;
    last = key;
  }
  return false;
}

export async function submitBgTicketLabels(userId: number, token: string, modeRaw = process.env.BG_TICKET_LABEL_SUBMIT): Promise<Record<string, number>> {
  const mode = labelSubmitMode(modeRaw);
  const counts: Record<string, number> = {};
  if (mode === 'off') return counts;
  const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
  const candidates = await loadCandidates(userId);
  counts.candidates = candidates.length;
  let posts = 0;
  for (const c of candidates) {
    try {
      const plan = planLabel(c);
      if (plan.kind === 'skip') { bump(plan.reason satisfies SkipReason); continue; }
      let buf: Buffer | null = null;
      try { buf = await readFile(join(FILES_DIR, String(c.orderId), plan.attachment.filename)); } catch { buf = null; }
      const problem = pdfProblem(buf);
      if (problem || !buf) { bump(problem ?? 'file-missing'); continue; }
      const ref = labelRef(plan.attachment.contentSha256 ?? sha256(buf));
      const ticket = String(c.supportId).trim();
      if (await chatHas(token, ticket, ref)) { bump('already-posted'); continue; }
      if (mode === 'shadow') { bump('wouldPost'); continue; }
      if (posts >= MAX_POSTS_PER_RUN) { bump('deferred'); continue; }
      posts++;
      try {
        await saveTicketMessage(token, buildLabelForm(ticket, c.orderId, ref, buf));
      } catch (e) {
        await recordGroupAction({
          userId, group: 'BG', action: 'upload_label', orderId: c.orderId, source: 'auto', ...groupActionOutcome(e),
          summary: 'return label upload to the ticket failed', detail: { ticket, ref },
        });
        throw e;
      }
      await recordGroupAction({
        userId, group: 'BG', action: 'upload_label', orderId: c.orderId, source: 'auto', result: 'ok',
        summary: 'return label uploaded to the ticket', detail: { ticket, ref },
      });
      bump((await chatHas(token, ticket, ref)) ? 'posted' : 'unconfirmed');
    } catch {
      bump('failed');
    }
  }
  console.log(`[bg-ticket-label] ${mode} ${JSON.stringify(counts)}`);
  return counts;
}
