import { prisma } from '@/lib/db';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';

export const RUN_PLAN = 'RUN_PLAN';
const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

export type RunPlanInputs = Record<string, string | number>;

/** The RUN_PLAN payload text, or null when the plan name or an input is not acceptable. Keys are sorted so equal requests dedupe. */
export function runPlanPayload(plan: string, inputs: RunPlanInputs): string | null {
  if (!NAME_RE.test(plan)) return null;
  const out: RunPlanInputs = {};
  for (const k of Object.keys(inputs).sort()) {
    const v = inputs[k];
    if (!KEY_RE.test(k)) return null;
    if (typeof v === 'number' ? !Number.isFinite(v) : typeof v !== 'string' || v.length > 2000) return null;
    out[k] = v;
  }
  return JSON.stringify({ plan, inputs: out });
}

export type RunPlanDeps = {
  hasCommand: (payload: string) => Promise<boolean>;
  createCommand: (payload: string, targetBrowser: string) => Promise<void>;
};

const defaultDeps: RunPlanDeps = {
  hasCommand: async payload => !!(await prisma.extensionCommand.findFirst({
    where: { type: RUN_PLAN, status: { in: ['pending', 'running'] }, payload }, select: { id: true },
  })),
  createCommand: async (payload, targetBrowser) => { await prisma.extensionCommand.create({ data: { type: RUN_PLAN, payload, targetBrowser } }); },
};

/** Queues one RUN_PLAN command unless an identical one is already waiting. Returns 'queued', 'duplicate' or 'invalid'. */
export async function queueRunPlan(
  plan: string, inputs: RunPlanInputs, targetBrowser: string = AMAZON_EXTENSION_TARGET, deps: RunPlanDeps = defaultDeps,
): Promise<'queued' | 'duplicate' | 'invalid'> {
  const payload = runPlanPayload(plan, inputs);
  if (payload == null) return 'invalid';
  if (await deps.hasCommand(payload)) return 'duplicate';
  await deps.createCommand(payload, targetBrowser);
  return 'queued';
}
