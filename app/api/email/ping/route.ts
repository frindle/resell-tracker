import { cloudflareCreds } from '@/lib/emailCreds';
import { emailPing } from '@/lib/emailPing';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  return new Response(null, { status: emailPing(req.headers.get('authorization'), (await cloudflareCreds())?.token) });
}
