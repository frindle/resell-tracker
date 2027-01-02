'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export const money = (c: number | null | undefined) =>
  c == null ? '-' : (c / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

// Store keys are lower case ("maple street"); typed names keep their own case.
export const nice = (s: string) => (s === s.toLowerCase() ? s.replace(/(^|\s)[a-z]/g, c => c.toUpperCase()) : s);

export async function api<T = unknown>(url: string, method = 'GET', body?: unknown): Promise<{ ok: boolean; data: T & { error?: string } }> {
  try {
    // The sign-in page in front of the tracker answers with a redirect once its session ends; the API never redirects.
    const r = await fetch(url, { method, redirect: 'manual', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    if (r.type === 'opaqueredirect') return { ok: false, data: { error: 'Your sign-in ended. Reload the page to sign in again.' } as T & { error?: string } };
    let data: unknown = {};
    try { data = await r.json(); } catch { /* empty */ }
    return { ok: r.ok, data: data as T & { error?: string } };
  } catch {
    return { ok: false, data: { error: 'Could not reach the server. Try again in a moment.' } as T & { error?: string } };
  }
}

const TABS = [
  { href: '/books', label: 'Overview' },
  { href: '/money', label: 'Money missing' },
  { href: '/books/darkbloom', label: 'Darkbloom' },
  { href: '/books/bank', label: 'Bank feed' },
  { href: '/books/costs', label: 'Costs' },
  { href: '/books/commissions', label: 'Commissions' },
  { href: '/loans', label: 'Loans' },
  { href: '/books/reconcile', label: 'Reconcile' },
  { href: '/books/reports', label: 'Reports' },
];
const SETUP_TABS = [
  { href: '/books/year-end', label: 'Year end' },
  { href: '/books/tax-year', label: '2026 taxes' },
  { href: '/books/start', label: 'Start for real' },
  { href: '/books/opening', label: 'Opening balances' },
  { href: '/books/parity', label: 'Parity' },
  { href: '/books/locks', label: 'Period locks' },
];

export function BooksShell({ title, children }: { title: string; children: React.ReactNode }) {
  const path = usePathname();
  const inSetup = SETUP_TABS.some(t => t.href === path);
  const tab = (t: { href: string; label: string }) => (
    <Link key={t.href} href={t.href} aria-current={path === t.href ? 'page' : undefined} className={`flex min-h-11 items-center rounded-md border px-3 focus-visible:outline-2 focus-visible:outline-blue-400 ${path === t.href ? 'border-blue-500 text-white bg-blue-950/40' : 'border-gray-700 text-gray-300 hover:text-white'}`}>{t.label}</Link>
  );
  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-5">
      <h1 className="text-xl font-semibold text-white">{title}</h1>
      {/* Money missing also opens for someone with Books off (app/layout.tsx sets data-books): no Books tabs then. */}
      <nav aria-label="Books" className="space-y-2 text-sm in-data-[books=off]:hidden">
        <div className="flex flex-wrap gap-2">{TABS.map(tab)}</div>
        <details open={inSetup}>
          <summary className="w-fit cursor-pointer rounded-md px-1 py-3 text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400">Setup and year end</summary>
          <div className="mt-2 flex flex-wrap gap-2">{SETUP_TABS.map(tab)}</div>
        </details>
      </nav>
      {children}
      <p className="border-t border-gray-800 pt-3 text-xs text-gray-400">Bookkeeping estimate for your records. Figures are estimates, not tax advice.</p>
    </div>
  );
}

export function Off() {
  return <div className="text-sm text-gray-400 border border-gray-800 rounded-md p-4">Books are off. Turn them on from the <a className="underline" href="/books">Books overview</a>.</div>;
}

const NUMERIC = /^[-+(]*\$?[\d,.]+%?\)?$/;
const isNum = (c: React.ReactNode) => typeof c === 'number' || (typeof c === 'string' && NUMERIC.test(c));

export function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  // A column is numeric when every cell is a number, a money string or a "-" placeholder.
  const right = head.map((_, j) => rows.some(r => isNum(r[j])) && rows.every(r => isNum(r[j]) || r[j] === '-'));
  const align = (j: number) => (right[j] ? 'text-right tabular-nums whitespace-nowrap' : 'text-left');
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-gray-400 text-xs"><tr className="border-b border-gray-800">{head.map((h, j) => <th key={h} className={`font-medium px-3 py-2 first:pl-0 last:pr-0 sm:first:pl-3 sm:last:pr-3 ${align(j)}`}>{h}</th>)}</tr></thead>
        <tbody>{rows.length === 0 ? <tr><td className="px-0 py-3 text-gray-400 sm:px-3" colSpan={head.length}>Nothing yet.</td></tr> : rows.map((r, i) => (
          <tr key={i} className="border-t border-gray-800 first:border-t-0">{r.map((c, j) => <td key={j} className={`px-3 py-1.5 text-gray-200 first:pl-0 last:pr-0 sm:first:pl-3 sm:last:pr-3 ${align(j)}`}>{c}</td>)}</tr>
        ))}</tbody>
      </table>
    </div>
  );
}
