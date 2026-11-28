import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { bundleReturnLabelPdf, labelImageType, partToPng, LABEL_PAGE } from './returnLabelBundle.ts';

const solid = (width: number, height: number, format: 'gif' | 'png' | 'jpeg') =>
  sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } } })[format]().toBuffer();

const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
const pageSizes = (pdf: Buffer) => [...pdf.toString('latin1').matchAll(/\/MediaBox \[([^\]]+)\]/g)].map(m => m[1].trim().split(/\s+/).map(Number));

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

test('label, slip and hazmat mark: one PDF, label page then a page for the rest, all 4x6', async () => {
  const pdf = await bundleReturnLabelPdf([
    { role: 'hazmat', bytes: await solid(556, 594, 'png') },
    { role: 'label', bytes: await solid(1800, 1200, 'gif') },
    { role: 'slip', bytes: await solid(467, 135, 'gif') },
  ]);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(pageCount(pdf), 2);
  for (const box of pageSizes(pdf)) assert.deepEqual(box, [0, 0, ...LABEL_PAGE]);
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
