import PDFDocument from 'pdfkit';
import sharp from 'sharp';

// One printable PDF for a return. A store's return page can hand out several images (Amazon: the carrier
// label, an authorization slip that goes in the box, a battery mark for the outside), but the group's
// ticket takes a single label file, so they all go into one PDF:
//   page 1..n  each carrier label, upright, filling a 4x6 in page
//   last page  the slip and any hazmat mark, each under a line saying where it goes
// Pure: bytes in, bytes out. Saving it on the order is the caller's job.

export type LabelPartRole = 'label' | 'slip' | 'hazmat';
export type LabelPart = { role: LabelPartRole; bytes: Buffer };

export const LABEL_PART_ROLES: readonly LabelPartRole[] = ['label', 'slip', 'hazmat'];

/** 4x6 in, portrait, in PDF points: the size label printers and label uploads expect. */
export const LABEL_PAGE: [number, number] = [288, 432];
const MARGIN = 14;
const CAPTION_GAP = 16;

export const PART_CAPTIONS: Record<Exclude<LabelPartRole, 'label'>, string> = {
  slip: 'Put this slip inside the box',
  hazmat: 'Stick this on the outside of the box',
};

/** The image types a return page serves its label parts as. Null = not an image we take. */
export function labelImageType(buf: Uint8Array): 'image/gif' | 'image/png' | 'image/jpeg' | null {
  if (buf.length >= 6) {
    const head = String.fromCharCode(...buf.subarray(0, 6));
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

type Png = { png: Buffer; width: number; height: number };

/**
 * PNG bytes pdfkit can place (it reads only PNG and JPEG), on white. A carrier label served sideways
 * (wider than tall, as Amazon's UPS label is) turns a quarter clockwise so it reads upright on a 4x6 page.
 */
export async function partToPng(part: LabelPart): Promise<Png> {
  const meta = await sharp(part.bytes).metadata();
  const sideways = part.role === 'label' && (meta.width ?? 0) > (meta.height ?? 0);
  let img = sharp(part.bytes).flatten({ background: '#ffffff' });
  if (sideways) img = img.rotate(90);
  const { data, info } = await img.png().toBuffer({ resolveWithObject: true });
  return { png: data, width: info.width, height: info.height };
}

/** The single PDF for a return's ticket. Throws when there is no carrier label or a part is not an image. */
export async function bundleReturnLabelPdf(parts: readonly LabelPart[]): Promise<Buffer> {
  if (!parts.some(p => p.role === 'label')) throw new Error('no carrier label to bundle');
  for (const p of parts) {
    if (!LABEL_PART_ROLES.includes(p.role)) throw new Error(`unknown label part: ${String(p.role)}`);
    if (!labelImageType(p.bytes)) throw new Error(`label part ${p.role} is not a GIF, PNG or JPEG`);
  }
  const labels = await Promise.all(parts.filter(p => p.role === 'label').map(partToPng));
  const extras = await Promise.all(
    parts.filter(p => p.role !== 'label').map(async p => ({ role: p.role as Exclude<LabelPartRole, 'label'>, ...(await partToPng(p)) })),
  );

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: LABEL_PAGE, margin: 0, autoFirstPage: false, info: { Title: 'Return label' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    for (const l of labels) {
      doc.addPage({ size: LABEL_PAGE, margin: 0 });
      doc.image(l.png, 0, 0, { fit: LABEL_PAGE, align: 'center', valign: 'center' });
    }
    if (extras.length) {
      doc.addPage({ size: LABEL_PAGE, margin: 0 });
      const width = LABEL_PAGE[0] - 2 * MARGIN;
      const slot = (LABEL_PAGE[1] - 2 * MARGIN) / extras.length;
      extras.forEach((e, i) => {
        const top = MARGIN + i * slot;
        doc.font('Helvetica-Bold').fontSize(10).text(PART_CAPTIONS[e.role], MARGIN, top, { width, align: 'center', lineBreak: false });
        doc.image(e.png, MARGIN, top + CAPTION_GAP, { fit: [width, slot - CAPTION_GAP - 8], align: 'center', valign: 'center' });
      });
    }
    doc.end();
  });
}
