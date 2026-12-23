// A saved email as a PDF (the Best Buy e-gift receipt on its order). Pure: raw message bytes in, PDF bytes out.
import PDFDocument from 'pdfkit';
import { simpleParser } from 'mailparser';

const MAX_BODY_CHARS = 30_000;

/**
 * The body text as the PDF shows it. Every URL becomes "[link]": CashStar links open the card, so they are never stored in plain text.
 * Only characters Helvetica (Latin-1) can show are kept, and the length is capped.
 */
export function receiptBodyText(text: string): string {
  return text
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '[link]')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/\S*/gi, '[link]')
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20,}/gi, '[code]')
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\n\x20-\x7e\xa0-\xff]/g, c => (/\s/.test(c) ? ' ' : '?'))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_BODY_CHARS);
}

/** A PDF of the message (title = subject; From, Date, Subject, then the text), or null when it is empty or unreadable. The creation date is the email's, so the same email gives the same bytes. */
export async function emailReceiptPdf(raw: Buffer): Promise<Buffer | null> {
  const mail = await simpleParser(raw).catch(() => null);
  const body = receiptBodyText(mail?.text ?? '');
  if (!mail || !body) return null;
  const subject = receiptBodyText(mail.subject ?? '').replace(/\n/g, ' ') || 'Receipt';
  const date = mail.date ?? new Date(0);
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'LETTER', margin: 54, info: { Title: subject, CreationDate: date } });
    const chunks: Buffer[] = [];
    pdf.on('data', (c: Buffer) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    pdf.font('Helvetica-Bold').fontSize(16).text(subject).moveDown(0.6);
    pdf.font('Helvetica').fontSize(10);
    pdf.text(`From: ${receiptBodyText(mail.from?.text ?? '').replace(/\n/g, ' ')}`);
    pdf.text(`Date: ${date.toISOString()}`);
    pdf.text(`Subject: ${subject}`).moveDown(0.8);
    pdf.text(body);
    pdf.end();
  });
}
