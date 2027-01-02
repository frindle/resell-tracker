import { prisma, getSetting } from '@/lib/db';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { decryptSetting } from '@/lib/secrets';
import { EGIFT_DEFAULT_EMAIL_KEY, pickEgiftEmail } from '@/lib/egiftEmail';
import { egiftSecretConfigured, parseEgiftCard, parseEgiftImage } from '@/lib/egiftScrape';
import { saveEgiftCard } from '@/lib/egiftCardSaveDb';

// Sidecar-only (extension-secret authenticated): what the eGift scrape needs
// for one order, decrypted: the delivery link and the address the cards were
// sent to (the order's own, else the user's default). Secrets and personal
// data: never logged, never echoed in errors, never cached.
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

// This route serves an access secret and personal data in the clear, so it
// never falls back to trusting the user-id header alone (the LAN-trust mode
// the other extension routes allow when no shared secret is set).
function secretMissing(): Response | null {
  return egiftSecretConfigured({ EXTENSION_SHARED_SECRET: process.env.EXTENSION_SHARED_SECRET })
    ? null
    : json({ error: 'EXTENSION_SHARED_SECRET is not configured on the server; eGift data is not served without it' }, 503);
}

export async function GET(req: Request) {
  try {
    const blocked = secretMissing();
    if (blocked) return blocked;
    const userId = resolveExtensionUserId(req, null);
    if (userId == null) return json({ error: 'unauthorized' }, 401);
    const orderId = Number(new URL(req.url).searchParams.get('orderId'));
    if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: 'Not found' }, 404);
    const order = await prisma.order.findFirst({
      where: { id: orderId, userId },
      select: { egiftLink: { select: { linkEnc: true } }, egiftEmail: { select: { emailEnc: true } } },
    });
    if (!order) return json({ error: 'Not found' }, 404);
    const def = await getSetting(userId, EGIFT_DEFAULT_EMAIL_KEY);
    const { email } = pickEgiftEmail(order.egiftEmail ? decryptSetting(order.egiftEmail.emailEnc) : null, def?.value);
    const link = order.egiftLink ? decryptSetting(order.egiftLink.linkEnc) : null;
    // A saved link that will not decrypt is a fault, not "no link".
    if (order.egiftLink && !link) return json({ error: 'stored link unreadable' }, 500);
    return json({ link, email });
  } catch {
    return json({ error: 'Internal error' }, 500);
  }
}

// One scraped card: body { orderId, cardNumber, pin?, merchant?, value?, image? }.
// Stored as an ordinary gift card on the order (same table the gift-card route
// writes). A card whose merchant/value could not be read is held for review
// (lib/giftCardReview.ts). A code already on the order is not added twice, so
// re-running a scrape is safe: it only fills in a card held for review and adds a missing photo.
export async function POST(req: Request) {
  try {
    const blocked = secretMissing();
    if (blocked) return blocked;
    const userId = resolveExtensionUserId(req, null);
    if (userId == null) return json({ error: 'unauthorized' }, 401);
    const body = await req.json().catch(() => null) as { orderId?: unknown } | null;
    const orderId = Number(body?.orderId);
    if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: 'Not found' }, 404);
    const card = parseEgiftCard(body);
    const image = parseEgiftImage(body);
    if (!card) return json({ error: 'a card number is required' }, 400);
    const saved = await saveEgiftCard(userId, orderId, card, image);
    return json(saved.json, saved.status);
  } catch {
    return json({ error: 'Internal error' }, 500);
  }
}
