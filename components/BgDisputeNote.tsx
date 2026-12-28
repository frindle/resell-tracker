'use client';

import { useEffect, useState } from 'react';

import { disputeLine, type StoredDispute } from '@/lib/bgDisputes';

/** The BuyingGroup price dispute(s) on this order, any status, in words: "Dispute: accepted, first seen ..., corrected to $2.00." */
export default function BgDisputeNote({ orderId }: { orderId: number }) {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    fetch('/api/buyinggroup/disputes').then(r => (r.ok ? r.json() : { disputes: [] })).catch(() => ({ disputes: [] }))
      .then(d => { if (live) setLines((d.disputes as StoredDispute[]).filter(x => x.orderId === orderId).map(disputeLine)); });
    return () => { live = false; };
  }, [orderId]);
  return <>{lines.map((l, i) => <p key={i} className="text-xs text-gray-300">{l}</p>)}</>;
}
