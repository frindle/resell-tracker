import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { ccApiFetch } from '@/lib/cardcenter';
import { shapeReservationDetails } from '@/lib/ccReservationDetails';
import { resState } from '@/lib/ccAutoSubmitPlan';
import { NextRequest } from 'next/server';

// GET /api/cardcenter/reservations?brand=DoorDash&value=50
// Returns open (Approved, not expired) CC reservations, optionally filtered by brand+value.
// With &pending=1 it returns the PENDING ones instead (any status that is not approved or over), each with CardCenter's own status word.
export async function GET(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    const { searchParams } = new URL(req.url);
    const brand = searchParams.get('brand')?.toLowerCase();
    const value = searchParams.get('value') ? parseFloat(searchParams.get('value')!) : null;

    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(userId, 'cc_email'),
      getSetting(userId, 'cc_password'),
    ]);
    if (!emailSetting?.value || !passwordSetting?.value) {
      return Response.json({ error: 'CardCenter credentials not configured' }, { status: 400 });
    }

    const res = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, '/Api/Reservations');
    if (!res.ok) return Response.json({ error: `CardCenter error ${res.status}` }, { status: 502 });

    const raw = await res.json() as { items?: unknown[] } | unknown[];
    const items = (Array.isArray(raw) ? raw : (raw as { items?: unknown[] }).items ?? []) as Array<{
      id: number;
      status: string;
      expired: boolean;
      permissions: Record<string, boolean>;
      brand: { name: string };
      value: number;
      quantity: number;
      submissionDeadline: string;
      buyOrder: { id: number; buyer?: { displayName?: string } };
      rate?: number;
      paymentTerms?: number;
      submissionTerms?: number;
      flexType?: string;
      date?: string;
    }>;

    const pending = searchParams.get('pending') === '1';
    const open = pending
      ? items.filter(r => typeof r.status === 'string' && resState({ status: r.status, expired: r.expired === true }) === 'pending')
      : items.filter(r => r.status === 'Approved' && !r.expired && r.permissions?.submit !== false);

    const filtered = open.filter(r => {
      if (brand) {
        const bn = r.brand?.name?.toLowerCase() ?? '';
        if (!bn.includes(brand) && !brand.includes(bn)) return false;
      }
      if (value != null && Math.abs(r.value - value) > 0.01) return false;
      return true;
    });

    return Response.json({
      reservations: filtered.map(r => ({
        id: r.id,
        brandName: r.brand?.name ?? '',
        value: r.value,
        quantity: r.quantity,
        submissionDeadline: r.submissionDeadline,
        buyOrderId: r.buyOrder?.id,
        status: r.status,
        details: shapeReservationDetails(r),
      })),
    });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/reservations/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
