import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { qrForStorage, bundleReturnLabelPdf, labelImageType, partToPng, labelBox, layoutExtras, PAGE, LABEL_SIZE, HAZMAT_WIDTH } from './returnLabelBundle.ts';

const solid = (width: number, height: number, format: 'gif' | 'png' | 'jpeg') =>
  sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } } })[format]().toBuffer();

const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
const pageSizes = (pdf: Buffer) => [...pdf.toString('latin1').matchAll(/\/MediaBox \[([^\]]+)\]/g)].map(m => m[1].trim().split(/\s+/).map(Number));
const inches = (pt: number) => pt / 72;

test('image types: GIF, PNG and JPEG only', async () => {
  assert.equal(labelImageType(await solid(4, 4, 'gif')), 'image/gif');
  assert.equal(labelImageType(await solid(4, 4, 'png')), 'image/png');
  assert.equal(labelImageType(await solid(4, 4, 'jpeg')), 'image/jpeg');
  assert.equal(labelImageType(Buffer.from('%PDF-1.7')), null);
  assert.equal(labelImageType(Buffer.from('<html>')), null);
  assert.equal(labelImageType(new Uint8Array()), null);
});

test('a sideways carrier label turns upright; slips and marks keep their shape', async () => {
  const label = await partToPng({ role: 'label', bytes: await solid(1800, 1200, 'gif') });
  assert.deepEqual([label.width, label.height], [1200, 1800]);
  const upright = await partToPng({ role: 'label', bytes: await solid(1200, 1800, 'png') });
  assert.deepEqual([upright.width, upright.height], [1200, 1800]);
  const slip = await partToPng({ role: 'slip', bytes: await solid(467, 135, 'gif') });
  assert.deepEqual([slip.width, slip.height], [467, 135]);
});

test('the label prints at exactly 4x6 in on Letter paper, inside the margins', () => {
  assert.deepEqual(PAGE.map(inches), [8.5, 11]);
  const b = labelBox();
  assert.deepEqual([inches(b.w), inches(b.h)], [4, 6]);
  assert.deepEqual(LABEL_SIZE.map(inches), [4, 6]);
  assert.equal(b.x, PAGE[0] - b.x - b.w); // centred
  assert.ok(b.y >= 36 && b.y + b.h <= PAGE[1] - 36);
});

test('slip at its on-screen size, battery mark border at least 100 mm, slip first, all on one page', () => {
  // Amazon's images: a 467x135 slip, a 556x594 mark whose hatched border spans 503 of its 556 px.
  const placed = layoutExtras([{ role: 'hazmat', width: 556, height: 594 }, { role: 'slip', width: 467, height: 135 }]);
  assert.deepEqual(placed.map(p => [p.role, p.page]), [['slip', 0], ['hazmat', 0]]);
  const [slip, mark] = placed;
  assert.equal(slip.box.w, (467 / 96) * 72);
  assert.equal(mark.box.w, HAZMAT_WIDTH);
  assert.ok((mark.box.w * (503 / 556) / 72) * 25.4 >= 100);
  assert.ok(Math.abs(mark.box.h / mark.box.w - 594 / 556) < 1e-9);
  for (const p of placed) {
    assert.ok(p.box.x >= 36 && p.box.x + p.box.w <= PAGE[0] - 36);
    assert.ok(p.box.y > p.captionY && p.box.y + p.box.h <= PAGE[1] - 36);
  }
  assert.ok(mark.captionY > slip.box.y + slip.box.h);
});

test('parts that do not fit go to the next page; a slip wider than the page shrinks to fit', () => {
  const marks = layoutExtras([1, 2, 3].map(() => ({ role: 'hazmat' as const, width: 556, height: 594 })));
  // A mark is about 4.8 in tall with its caption, so two do not fit on one Letter page.
  assert.deepEqual(marks.map(p => p.page), [0, 1, 2]);
  for (const p of marks) assert.ok(p.box.y + p.box.h <= PAGE[1] - 36);
  const [wide] = layoutExtras([{ role: 'slip', width: 2000, height: 100 }]);
  assert.equal(wide.box.w, PAGE[0] - 72);
});

test('label, slip and hazmat mark: one PDF, label page then a page for the rest, all Letter', async () => {
  const pdf = await bundleReturnLabelPdf([
    { role: 'hazmat', bytes: await solid(556, 594, 'png') },
    { role: 'label', bytes: await solid(1800, 1200, 'gif') },
    { role: 'slip', bytes: await solid(467, 135, 'gif') },
  ]);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(pageCount(pdf), 2);
  for (const box of pageSizes(pdf)) assert.deepEqual(box, [0, 0, ...PAGE]);
});

test('a label alone is one page', async () => {
  const pdf = await bundleReturnLabelPdf([{ role: 'label', bytes: await solid(1800, 1200, 'gif') }]);
  assert.equal(pageCount(pdf), 1);
});

test('no carrier label, or a part that is not an image, is refused', async () => {
  await assert.rejects(bundleReturnLabelPdf([{ role: 'slip', bytes: await solid(10, 10, 'gif') }]), /no carrier label/);
  await assert.rejects(
    bundleReturnLabelPdf([{ role: 'label', bytes: await solid(10, 10, 'gif') }, { role: 'slip', bytes: Buffer.from('<html>') }]),
    /not a GIF, PNG or JPEG/,
  );
  await assert.rejects(
    bundleReturnLabelPdf([{ role: 'label', bytes: await solid(10, 10, 'gif') }, { role: 'other' as never, bytes: await solid(4, 4, 'png') }]),
    /unknown label part/,
  );
});

test('qrForStorage: PNG and JPEG unchanged, GIF becomes PNG, others refused', async () => {
  const png = await solid(4, 4, 'png');
  const jpg = await solid(4, 4, 'jpeg');
  const gif = await solid(4, 4, 'gif');
  assert.deepEqual((await qrForStorage(png)).bytes, png);
  assert.equal((await qrForStorage(jpg)).mime, 'image/jpeg');
  const g = await qrForStorage(gif);
  assert.equal(g.mime, 'image/png');
  assert.equal(labelImageType(g.bytes), 'image/png');
  await assert.rejects(() => qrForStorage(Buffer.from('%PDF-1.4')));
});
