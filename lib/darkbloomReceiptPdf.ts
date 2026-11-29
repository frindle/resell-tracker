// The PDF of an order record (lib/darkbloomReceipt.ts orderReceiptDoc), for a Darkbloom purchase with no receipt file.
import PDFDocument from 'pdfkit';
import { centsText, type ReceiptDoc } from './darkbloomReceipt.ts';

/** A one-page PDF. Fixed creation date (the order's), so the same order always gives the same bytes. */
export function buildReceiptPdf(doc: ReceiptDoc, createdOn: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'LETTER', margin: 54, info: { Title: doc.title, CreationDate: new Date(`${createdOn}T12:00:00Z`) } });
    const chunks: Buffer[] = [];
    pdf.on('data', (c: Buffer) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    pdf.font('Helvetica-Bold').fontSize(18).text(doc.title).moveDown(0.6);
    pdf.font('Helvetica').fontSize(11);
    for (const h of doc.head) pdf.text(h);
    pdf.moveDown(0.8).font('Helvetica-Bold').text('Items').font('Helvetica');
    if (doc.items.length) for (const i of doc.items) pdf.text(i); else pdf.text('(none listed)');
    pdf.moveDown(0.8);
    for (const t of doc.totals) pdf.text(`${t.label}: ${centsText(t.cents)}`);
    pdf.moveDown(1.2).fontSize(9).fillColor('#555555').text(doc.footer);
    pdf.end();
  });
}
