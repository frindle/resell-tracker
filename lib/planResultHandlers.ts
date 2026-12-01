import { amazonReturnLabelRequest, type PlanResultRegistry } from '@/lib/planResult';
import { saveAmazonReturnLabel } from '@/lib/amazonReturnLabelSave';

// One handler per plan name. Adding a plan that only reads a page needs none (an unknown plan answers 404 and the
// extension reports the failure); a plan whose result must be saved adds an entry here and deploys the tracker.
export const PLAN_RESULT_HANDLERS: PlanResultRegistry = {
  amazonReturnLabel: ctx => saveAmazonReturnLabel(ctx.userId, amazonReturnLabelRequest(ctx.data, ctx.files)),
};
