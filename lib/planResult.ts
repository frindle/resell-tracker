// POST /api/extension/plan-result: the generic result post of a format-2 plan (lib/plan2.ts). The extension sends
// { commandId, plan, planVersion, data, files:[{role, mime, b64}] }; a handler keyed by plan name decides what to
// save. This file is the pure side (checking the body, mapping a plan's result to an existing request shape, running
// a registry), so it is testable without a database. Nothing here logs ids, urls or file bytes.

export const MAX_RESULT_FILES = 8;
export const MAX_RESULT_BODY_CHARS = 40 * 1024 * 1024;
const FILE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'];
const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const ROLE_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

export type ResultFile = { role: string; mime: string; b64: string };
export type PlanResult = { commandId: number | null; plan: string; planVersion: number; data: Record<string, unknown>; files: ResultFile[] };
export type PlanResultCheck = { ok: true; value: PlanResult } | { ok: false; error: string };
export type HandlerAnswer = { status: number; json: Record<string, unknown> };
export type PlanResultCtx = { userId: number; commandId: number | null; planVersion: number; data: Record<string, unknown>; files: ResultFile[] };
export type PlanResultHandler = (ctx: PlanResultCtx) => Promise<HandlerAnswer>;
export type PlanResultRegistry = Readonly<Record<string, PlanResultHandler>>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parsePlanResult(body: unknown): PlanResultCheck {
  if (!isObj(body)) return { ok: false, error: 'body must be an object' };
  const { commandId, plan, planVersion, data, files } = body;
  if (typeof plan !== 'string' || !NAME_RE.test(plan)) return { ok: false, error: 'plan is not a valid name' };
  if (typeof planVersion !== 'number' || !Number.isInteger(planVersion) || planVersion < 0) return { ok: false, error: 'planVersion must be an integer' };
  if (commandId != null && (typeof commandId !== 'number' || !Number.isInteger(commandId) || commandId < 1)) return { ok: false, error: 'commandId must be a positive integer or null' };
  if (data != null && !isObj(data)) return { ok: false, error: 'data must be an object' };
  if (files != null && (!Array.isArray(files) || files.length > MAX_RESULT_FILES)) return { ok: false, error: `files must be a list of up to ${MAX_RESULT_FILES}` };
  const out: ResultFile[] = [];
  const roles = new Set<string>();
  for (const f of (files ?? []) as unknown[]) {
    if (!isObj(f) || typeof f.role !== 'string' || !ROLE_RE.test(f.role)) return { ok: false, error: 'file role is not valid' };
    if (typeof f.mime !== 'string' || !FILE_MIMES.includes(f.mime)) return { ok: false, error: 'file type is not allowed' };
    if (typeof f.b64 !== 'string' || !f.b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(f.b64)) return { ok: false, error: 'file data must be base64' };
    if (roles.has(f.role)) return { ok: false, error: 'duplicate file role' };
    roles.add(f.role);
    out.push({ role: f.role, mime: f.mime, b64: f.b64 });
  }
  return { ok: true, value: { commandId: (commandId as number | null | undefined) ?? null, plan, planVersion, data: (data as Record<string, unknown> | null | undefined) ?? {}, files: out } };
}

/** Runs the handler registered for the plan. An unknown plan is a 404 and nothing is saved. */
export async function dispatchPlanResult(registry: PlanResultRegistry, userId: number, r: PlanResult): Promise<HandlerAnswer> {
  const handler = Object.prototype.hasOwnProperty.call(registry, r.plan) ? registry[r.plan] : undefined;
  if (!handler) return { status: 404, json: { error: 'no handler for this plan' } };
  try {
    return await handler({ userId, commandId: r.commandId, planVersion: r.planVersion, data: r.data, files: r.files });
  } catch {
    return { status: 500, json: { error: 'failed' } };
  }
}

const RETURN_LABEL_ROLES = ['label', 'slip', 'hazmat', 'qr', 'page'];

/**
 * The amazonReturnLabel plan's result as the request POST /api/extension/return-label takes (lib/amazonReturnLabel.ts
 * checks it again, so nothing here is trusted). Files with another role are dropped.
 */
export function amazonReturnLabelRequest(data: Record<string, unknown>, files: readonly ResultFile[]): Record<string, unknown> {
  return {
    orderId: data.orderId,
    store: 'amazon',
    rmaId: data.rmaId,
    ...(typeof data.returnTracking === 'string' ? { returnTracking: data.returnTracking } : {}),
    parts: files.filter(f => RETURN_LABEL_ROLES.includes(f.role)).map(f => ({ role: f.role, data: f.b64 })),
  };
}
