'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import type { AlertHealth } from '@/lib/alertHealth';

const EVERY_MS = 5 * 60_000;

/** On every page: says so when no alert can reach the user, or when a check has stopped running. Not dismissable: it goes when it is fixed. */
export default function AlertHealthBanner() {
  const pathname = usePathname();
  const [banner, setBanner] = useState<AlertHealth['banner']>(null);
  useEffect(() => {
    let live = true;
    const load = () => fetch('/api/alerts/health').then(r => (r.ok ? r.json() : null)).then((h: AlertHealth | null) => { if (live && h) setBanner(h.banner); }).catch(() => {});
    load();
    const t = setInterval(load, EVERY_MS);
    window.addEventListener('alert-health', load); // Settings: keys saved or a test sent
    return () => { live = false; clearInterval(t); window.removeEventListener('alert-health', load); };
  }, [pathname]);
  if (!banner) return null;
  return (
    <div role="alert" className="border-b border-red-800 bg-red-950/80 text-red-100">
      <div className="mx-auto max-w-7xl px-4 py-2.5 text-sm">
        <p className="font-semibold">{banner.title}</p>
        <ul className="mt-0.5 space-y-0.5 break-words text-red-200">
          {banner.lines.map(l => <li key={l}>{l}</li>)}
        </ul>
        <p className="mt-1 flex flex-wrap gap-x-4">
          <Link href="/settings#alerts" className="underline hover:text-white">Fix it in Settings</Link>
          <Link href="/money" className="underline hover:text-white">See what is owed</Link>
        </p>
      </div>
    </div>
  );
}
