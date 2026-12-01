import { amazonReturnLabelRequest, checkAmazonLabelCommand, type PlanResultRegistry } from '@/lib/planResult';
import { saveAmazonReturnLabel } from '@/lib/amazonReturnLabelSave';
import { prisma } from '@/lib/db';

// One handler per plan name. Adding a plan that only reads a page needs none (an unknown plan answers 404 and the
// extension reports the failure); a plan whose result must be saved adds an entry here and deploys the tracker.
export const PLAN_RESULT_HANDLERS: PlanResultRegistry = {
  amazonReturnLabel: async ctx => {
    const row = ctx.commandId == null ? null : await prisma.extensionCommand.findUnique({ where: { id: ctx.commandId }, select: { type: true, payload: true, status: true } });
    const bad = checkAmazonLabelCommand(row, ctx.data);
    if (bad) return { status: 400, json: { error: bad } };
    return saveAmazonReturnLabel(ctx.userId, amazonReturnLabelRequest(ctx.data, ctx.files));
  },
};
