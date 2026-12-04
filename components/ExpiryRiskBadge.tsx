'use client';

import { useEffect, useState } from 'react';
import { riskText, type CommitmentRisk, type RiskGroup } from '@/lib/commitmentExpiryRisk';

// Flags on the group pages for commitments that will miss their deadline: one fetch per page, a badge per row id.
export function useExpiryRisks(group: RiskGroup): Map<number, CommitmentRisk> {
  const [risks, setRisks] = useState<Map<number, CommitmentRisk>>(new Map());
  useEffect(() => {
    let live = true;
    fetch('/api/commitment-expiry-risk')
      .then(r => r.json() as Promise<{ risks?: CommitmentRisk[] }>)
      .then(d => { if (live && d.risks) setRisks(new Map(d.risks.filter(r => r.group === group).map(r => [r.id, r]))); })
      .catch(() => { /* the flag is extra; the page works without it */ });
    return () => { live = false; };
  }, [group]);
  return risks;
}

export default function ExpiryRiskBadge({ risk }: { risk: CommitmentRisk | undefined }) {
  if (!risk) return null;
  const past = risk.overdue;
  return (
    <span
      title={`${risk.deadlineKind === 'expiry' ? 'Expires' : risk.deadlineKind === 'tracking' ? 'Tracking due' : 'Order due'} ${risk.deadlineDay}`}
      className={`px-2 py-0.5 rounded border text-xs ${past ? 'bg-red-900/40 text-red-300 border-red-800' : 'bg-amber-900/40 text-amber-300 border-amber-800'}`}
    >
      At risk: {riskText(risk)}
    </span>
  );
}
