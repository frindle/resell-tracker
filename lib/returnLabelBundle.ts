import PDFDocument from 'pdfkit';
import sharp from 'sharp';

// One printable PDF for a return, on US Letter paper with every part at actual size, so it prints from any
// office printer at 100% and is cut out. A store's return page can hand out several images (Amazon: the
// carrier label, an authorization slip that goes in the box, a battery mark for the outside), but the
// group's ticket takes a single label file, so they all go into one PDF:
//   page 1..n  each carrier label, upright, at 4x6 in, inside a dashed cut line
//   last page  the slip and any hazmat mark, each under a line saying where it goes
// Pure: bytes in, bytes out. Saving it on the order is the caller's job.

export type LabelPartRole = 'label' | 'slip' | 'hazmat';
export type LabelPart = { role: LabelPartRole; bytes: Buffer };

export const LABEL_PART_ROLES: readonly LabelPartRole[] = ['label', 'slip', 'hazmat'];

const PT = 72; // PDF points per inch
/** US Letter, portrait, in PDF points. */
export const PAGE: [number, number] = [8.5 * PT, 11 * PT];
/** A carrier label is 4x6 in and prints at exactly that size, never fitted to the page. */
export const LABEL_SIZE: [number, number] = [4 * PT, 6 * PT];
/**
 * The lithium battery mark's hatched border must be at least 100 mm wide. Amazon's image runs the border
 * across about 90% of its width, so 4.5 in wide gives a border of about 103 mm.
 */
export const HAZMAT_WIDTH = 4.5 * PT;
/** The slip prints at the size the store's page shows it (96 px to the inch). */
const SLIP_DPI = 96;
const MARGIN = 0.5 * PT;
const CAPTION_GAP = 18;
const SECTION_GAP = 36;

export const PART_CAPTIONS: Record<Exclude<LabelPartRole, 'label'>, string> = {
  slip: 'Put this slip inside the box',
  hazmat: 'Stick this on the outside of the box',
};

/** Under each label: browsers often print PDFs "fit to page", which would shrink the label. */
export const PRINT_NOTE = 'Print at 100% (Actual size), then cut on the dashed line.';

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
 * (wider than tall, as Amazon's UPS label is) turns a quarter clockwise so it reads upright.
 */
export async function partToPng(part: LabelPart): Promise<Png> {
  const meta = await sharp(part.bytes).metadata();
  const sideways = part.role === 'label' && (meta.width ?? 0) > (meta.height ?? 0);
  let img = sharp(part.bytes).flatten({ background: '#ffffff' });
  if (sideways) img = img.rotate(90);
  const { data, info } = await img.png().toBuffer({ resolveWithObject: true });
  return { png: data, width: info.width, height: info.height };
}

/** A rectangle in PDF points, from the page's top left. */
export type Box = { x: number; y: number; w: number; h: number };

/** Where a label goes on its page: 4x6 in, centred, half an inch from the top. */
export const labelBox = (): Box => ({ x: (PAGE[0] - LABEL_SIZE[0]) / 2, y: MARGIN, w: LABEL_SIZE[0], h: LABEL_SIZE[1] });

type ExtraRole = Exclude<LabelPartRole, 'label'>;
export type PlacedExtra = { role: ExtraRole; page: number; captionY: number; box: Box };

/** The printed size of a slip or mark: the slip at its on-screen size, the mark at its legal minimum. */
function extraSize(role: ExtraRole, width: number, height: number): { w: number; h: number } {
  const maxW = PAGE[0] - 2 * MARGIN;
  if (role === 'hazmat') return { w: HAZMAT_WIDTH, h: (HAZMAT_WIDTH * height) / width };
  const w = Math.min((width / SLIP_DPI) * PT, maxW);
  return { w, h: (w * height) / width };
}

/**
 * Lays out the slips and marks after the labels: slips first, each centred under its caption, stacked down
 * the page; a part that would run past the bottom margin starts the next page (page 0 = the first one after
 * the labels).
 */
export function layoutExtras(extras: readonly { role: ExtraRole; width: number; height: number }[]): PlacedExtra[] {
  const order = [...extras].sort((a, b) => (a.role === b.role ? 0 : a.role === 'slip' ? -1 : 1));
  const placed: PlacedExtra[] = [];
  let page = 0;
  let y = MARGIN;
  for (const e of order) {
    const { w, h } = extraSize(e.role, e.width, e.height);
    if (y > MARGIN && y + CAPTION_GAP + h > PAGE[1] - MARGIN) {
      page++;
      y = MARGIN;
    }
    placed.push({ role: e.role, page, captionY: y, box: { x: (PAGE[0] - w) / 2, y: y + CAPTION_GAP, w, h } });
    y += CAPTION_GAP + h + SECTION_GAP;
  }
  return placed;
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
    parts.filter(p => p.role !== 'label').map(async p => ({ role: p.role as ExtraRole, ...(await partToPng(p)) })),
  );
  const pngByRole = new Map<ExtraRole, Png[]>();
  for (const e of extras) pngByRole.set(e.role, [...(pngByRole.get(e.role) ?? []), e]);
  const placed = layoutExtras(extras);

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: PAGE, margin: 0, autoFirstPage: false, info: { Title: 'Return label' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const cutLine = (b: Box) => doc.save().lineWidth(0.5).strokeColor('#888888').dash(4, { space: 3 }).rect(b.x, b.y, b.w, b.h).stroke().undash().restore();

    for (const l of labels) {
      doc.addPage({ size: PAGE, margin: 0 });
      const b = labelBox();
      doc.image(l.png, b.x, b.y, { fit: [b.w, b.h], align: 'center', valign: 'center' });
      cutLine(b);
      doc.font('Helvetica').fontSize(9).fillColor('#555555')
        .text(PRINT_NOTE, MARGIN, b.y + b.h + 10, { width: PAGE[0] - 2 * MARGIN, align: 'center', lineBreak: false })
        .fillColor('#000000');
    }
    // The layout sorted slips first; take each role's images in the order they came.
    const taken = new Map<ExtraRole, number>();
    let page = -1;
    for (const p of placed) {
      if (p.page !== page) {
        doc.addPage({ size: PAGE, margin: 0 });
        page = p.page;
      }
      const i = taken.get(p.role) ?? 0;
      taken.set(p.role, i + 1);
      const png = pngByRole.get(p.role)![i];
      doc.font('Helvetica-Bold').fontSize(11).text(PART_CAPTIONS[p.role], MARGIN, p.captionY, { width: PAGE[0] - 2 * MARGIN, align: 'center', lineBreak: false });
      doc.image(png.png, p.box.x, p.box.y, { width: p.box.w, height: p.box.h });
      if (p.role === 'hazmat') cutLine(p.box);
    }
    doc.end();
  });
}

/**
 * The QR code image as stored on the order: PNG and JPEG as they came; a GIF becomes a PNG, because the
 * order page's file server and viewer only open PNG and JPEG. Throws when the bytes are not an image we take.
 */
export async function qrForStorage(bytes: Buffer): Promise<{ bytes: Buffer; mime: 'image/png' | 'image/jpeg'; ext: 'png' | 'jpg' }> {
  const type = labelImageType(bytes);
  if (!type) throw new Error('qr is not a GIF, PNG or JPEG');
  if (type === 'image/png') return { bytes, mime: 'image/png', ext: 'png' };
  if (type === 'image/jpeg') return { bytes, mime: 'image/jpeg', ext: 'jpg' };
  const png = await sharp(bytes).flatten({ background: '#ffffff' }).png().toBuffer();
  return { bytes: png, mime: 'image/png', ext: 'png' };
}
