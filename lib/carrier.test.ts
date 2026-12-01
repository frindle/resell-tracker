import test from 'node:test';
import assert from 'node:assert/strict';
import { carrierFromTrackingNumber } from './carrier.ts';

test('20-digit USPS numbers with 70/23/03 prefixes are USPS, not FedEx', () => {
  assert.equal(carrierFromTrackingNumber('70123456789012345678'), 'USPS');
  assert.equal(carrierFromTrackingNumber('23123456789012345678'), 'USPS');
  assert.equal(carrierFromTrackingNumber('03123456789012345678'), 'USPS');
  assert.equal(carrierFromTrackingNumber('92123456789012345678'), 'USPS');
});

test('22-digit USPS and international USPS still work', () => {
  assert.equal(carrierFromTrackingNumber('9400111899223197428490'), 'USPS');
  assert.equal(carrierFromTrackingNumber('EC123456789US'), 'USPS');
});

test('other FedEx and UPS formats are unchanged', () => {
  assert.equal(carrierFromTrackingNumber('1Z999AA10123456784'), 'UPS');
  assert.equal(carrierFromTrackingNumber('123456789012345'), 'FedEx');
  assert.equal(carrierFromTrackingNumber('12345678901234567890'), 'FedEx');
  assert.equal(carrierFromTrackingNumber('961234567890123456789'), 'FedEx');
  assert.equal(carrierFromTrackingNumber('123456789012'), 'FedEx');
  assert.equal(carrierFromTrackingNumber('abc'), null);
});
