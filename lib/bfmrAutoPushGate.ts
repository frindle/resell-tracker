// An automatic push must never send a number the reservation does not need, nor overwrite a different one.
export function autoPushBlock(orderNumber: string | null | undefined, reservationBfmrOrderId: string | null | undefined): string | null {
  if (!orderNumber?.trim()) return 'order has no order number';
  if (reservationBfmrOrderId?.trim()) return 'reservation already has an order number';
  return null;
}
