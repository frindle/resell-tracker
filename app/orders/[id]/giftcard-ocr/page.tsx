/**
 * Gift-card OCR review screen.
 *
 * `notFound()` fires before anything renders unless GIFTCARD_OCR_ENABLED ===
 * 'true'; with the flag off this URL is a 404 and the order page shows no link.
 * With it on, a gift-card order's page links here ("Read card photos").
 *
 * Reachable, when enabled, at /orders/<id>/giftcard-ocr.
 */

import { notFound } from 'next/navigation';
import { isGiftCardOcrEnabled } from '@/lib/giftCardOcr';
import GiftCardOcrReview from '@/components/GiftCardOcrReview';

export default async function GiftCardOcrPage({ params }: { params: Promise<{ id: string }> }) {
  if (!isGiftCardOcrEnabled()) notFound();
  const { id } = await params;
  const orderId = parseInt(id);
  if (isNaN(orderId)) notFound();
  return <GiftCardOcrReview orderId={orderId} />;
}
