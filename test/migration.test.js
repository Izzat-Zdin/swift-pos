'use strict';
// Unit tests for the data migration (report Section 3.6).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const m = require('../deploy/migrate');

const SRC = path.join(__dirname, '..', 'migration', 'legacy-export');
const MAP = path.join(__dirname, '..', 'migration', 'field-map.json');
const run = m.migrate(SRC, MAP);

test('migration removes duplicates and keeps every real record', function () {
  assert.equal(run.report.raw.products, 11);
  assert.equal(run.dataset.products.length, 10);   // one duplicate product row removed
  assert.equal(run.dataset.members.length, 8);     // one duplicate member removed
});

test('migration normalises codes, prices, categories and barcodes', function () {
  const p = function (sku) { return run.dataset.products.find(function (x) { return x.sku === sku; }); };
  assert.ok(p('SH-LOAF-BLK-39'), 'lower-case code with spaces becomes SH-LOAF-BLK-39');
  assert.equal(p('SH-SNK-WHT-40').category, 'Shoes');          // filled from the code prefix
  assert.equal(p('BG-CROSS-BLK').price, 189);                  // "RM 189"
  assert.equal(p('SH-HEEL-NUD-37').barcode, '9556001000040');  // wrong check digit corrected
  assert.equal(p('AC-SCRF-RED').barcode, '9556001000101');     // space removed
  assert.equal(p('SH-LOAF-BLK-38').name, 'Leather Loafer Black 38');
});

test('migration maps legacy branches and verifies totals', function () {
  const e = run.report.expected;
  assert.deepEqual(e.stockByOutlet, { MVM: 49, KLCC: 41, MLK: 26, WEB: 57 });
  assert.equal(e.stockUnits, 173);
  assert.equal(e.memberPoints, 5575);
});

test('member phone numbers are normalised to one format', function () {
  const phones = run.dataset.members.map(function (x) { return x.phone; });
  assert.ok(phones.every(function (ph) { return /^0\d{8,10}$/.test(ph); }));
  assert.ok(phones.indexOf('0198765432') >= 0); // from +60198765432
});

test('staging copy hides member names (PDPA)', function () {
  const masked = m.mask(run.dataset);
  assert.ok(masked.members.every(function (x) { return /^Test Member \d{3}$/.test(x.name); }));
  assert.equal(m.maskPhone('0123456789'), '012****789');
});

test('EAN-13 check digit', function () {
  assert.equal(m.ean13Check('955600100004'), '0');
  assert.equal(m.ean13Check('955600100001'), '9');
});
