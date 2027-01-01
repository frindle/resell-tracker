import type { Metadata } from 'next';
import { Geist } from 'next/font/google';
import './globals.css';
import { getSessionUser } from '@/lib/auth';
import { booksEnabled } from '@/lib/books/service';
import { budgetAccess } from '@/lib/budget/access';
import NavBar from '@/components/NavBar';
import FirefoxInputGuard from '@/components/FirefoxInputGuard';
import SyncStatusIndicator from '@/components/SyncStatusIndicator';
import AlertHealthBanner from '@/components/AlertHealthBanner';
import { version } from '@/package.json';

const geist = Geist({ subsets: ['latin'], variable: '--font-geist-sans' });

export const metadata: Metadata = {
  title: 'Reselling',
  description: 'Track reselling profit & loss',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await getSessionUser();
  const [booksOn, budgetOn] = user ? await Promise.all([booksEnabled(user.id), budgetAccess(user.id)]) : [false, false];

  return (
    <html lang="en" className={`${geist.variable} h-full`}>
      <body data-books={booksOn ? 'on' : 'off'} className="min-h-full bg-gray-950 text-gray-100 antialiased">
        <FirefoxInputGuard />
        <NavBar version={version} userName={user?.name} booksOn={booksOn} budgetOn={budgetOn} />
        {user && <AlertHealthBanner />}
        <main className="mx-auto max-w-7xl px-4 py-6 md:py-8">{children}</main>
        {/* Renders nothing unless a sync is queued, running, or finished in
            the last few minutes -- so it is invisible except when it has
            something true to say. Not shown to signed-out visitors. */}
        {user && <SyncStatusIndicator />}
      </body>
    </html>
  );
}
