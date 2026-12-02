// POST /api/extension/plan-result: the generic result post of a format-2 plan (lib/plan2.ts). The extension sends
// { commandId, plan, planVersion, data, files:[{role, mime, b64}] }; a handler keyed by plan name decides what to
// save. This file is the pure side (checking the body, mapping a plan's result to an existing request shape, running
// a registry), so it is testable without a database. Nothing here logs ids, urls or file bytes.

export const MAX_RESULT_FILES = 8;
export const MAX_RESULT_BODY_CHARS = 30 * 1024 * 1024  // matches proxyClientMaxBodySize (30mb) in next.config.ts, so the route answers 413 first;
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

const RMA_RE = /^[A-Za-z0-9]{6,40}$/;
const LABEL_PATH_RE = /^\/spr\/returns\/label\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * The checks the built-in return-label runner made, applied where a plan result is saved: the command the result
 * claims must be a running label command for the same order and rmaId, the store (when named) must be amazon, and the
 * label page url must be https www.amazon.com /spr/returns/label/<uuid> with exactly one rmaId equal to the payload's.
 * (The ShipperLabel path of the image itself is pinned by the plan's srcRx.) Returns an error text, or null when fine.
 */
export function checkAmazonLabelCommand(row: { type: string; payload: string | null; status: string } | null, data: Record<string, unknown>): string | null {
  if (!row) return 'unknown command';
  if (row.status !== 'running') return 'command is not running';
  if (row.type !== 'RUN_PLAN' && row.type !== 'FETCH_RETURN_LABEL') return 'command is not a label command';
  let p: unknown = null;
  try { p = row.payload ? JSON.parse(row.payload) : null; } catch { return 'command payload is not valid'; }
  if (!isObj(p)) return 'command payload is not valid';
  let inputs: Record<string, unknown> = p;
  if (row.type === 'RUN_PLAN') {
    if (p.plan !== 'amazonReturnLabel' || !isObj(p.inputs)) return 'command is for another plan';
    inputs = p.inputs;
  }
  if ('store' in inputs && inputs.store !== 'amazon') return 'store must be amazon';
  if (typeof inputs.rmaId !== 'string' || !RMA_RE.test(inputs.rmaId)) return 'rmaId is not valid';
  if (inputs.rmaId !== data.rmaId) return 'rmaId does not match the command';
  if (typeof inputs.orderId !== 'number' || inputs.orderId !== data.orderId) return 'orderId does not match the command';
  if (typeof inputs.labelUrl !== 'string') return 'labelUrl is not valid';
  let u: URL;
  try { u = new URL(inputs.labelUrl); } catch { return 'labelUrl is not valid'; }
  if (u.protocol !== 'https:' || u.hostname !== 'www.amazon.com' || u.port || u.username || u.password) return 'labelUrl host not allowed';
  if (!LABEL_PATH_RE.test(u.pathname)) return 'labelUrl path not allowed';
  const ids = u.searchParams.getAll('rmaId');
  if (ids.length !== 1 || ids[0] !== inputs.rmaId) return 'labelUrl rmaId mismatch';
  return null;
}

/** The request body as text, or null when it is over `maxBytes`. The declared length is checked first, then the bytes as they arrive, so an oversized body is never held whole. */
export async function readTextCapped(req: { headers: { get(n: string): string | null }; body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
