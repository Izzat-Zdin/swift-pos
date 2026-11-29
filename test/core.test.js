'use strict';
// Unit tests for the business rules (run on every change by the pipeline).
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/core');
const seed = require('../src/seed');

const db = seed.create();
const P = db.products;
const rules = db.promotions;

test('prices a simple sale with no promotion', function () {
  const r = core.priceCart([{ sku: 'AC-BELT-BLK', qty: 1 }], P, rules);
  assert.equal(r.total, 99);
  assert.equal(r.discount, 0);
});

test('"Buy 2 Bags, 20% off" needs at least two bags', function () {
  const one = core.priceCart([{ sku: 'BG-TOTE-TAN', qty: 1 }], P, rules);
  assert.equal(one.discount, 0);
  const two = core.priceCart([{ sku: 'BG-TOTE-TAN', qty: 1 }, { sku: 'BG-CROSS-BLK', qty: 1 }], P, rules);
  assert.equal(two.subtotal, 518);
  assert.equal(two.discount, 103.6);
  assert.equal(two.total, 414.4);
});

test('member-only discount applies only to members', function () {
  const guest = core.priceCart([{ sku: 'AC-WALL-BRN', qty: 1 }], P, rules, { member: false });
  const member = core.priceCart([{ sku: 'AC-WALL-BRN', qty: 1 }], P, rules, { member: true });
  assert.equal(guest.total, 119);
  assert.equal(member.total, 107.1);
});

test('each line keeps the best single discount; discounts are not stacked', function () {
  const r = core.priceCart([{ sku: 'BG-TOTE-TAN', qty: 2 }], P, rules, { member: true });
  assert.equal(r.lines[0].rule, 'Buy 2 Bags, 20% off');
  assert.equal(r.discount, 131.6);
});

test('inactive and expired rules are ignored', function () {
  const custom = [
    { name: 'Off', active: false, condition: {}, reward: { type: 'percent', value: 50 } },
    { name: 'Expired', active: true, endDate: '2020-01-01', condition: {}, reward: { type: 'percent', value: 50 } }
  ];
  assert.equal(core.priceCart([{ sku: 'AC-BELT-BLK', qty: 1 }], P, custom).total, 99);
});

test('rejects unknown items and bad quantities', function () {
  assert.throws(function () { core.priceCart([{ sku: 'NOPE', qty: 1 }], P, rules); }, /Unknown SKU/);
  assert.throws(function () { core.priceCart([{ sku: 'AC-BELT-BLK', qty: 0 }], P, rules); }, /Quantity/);
});

test('stock is the sum of movements, so two offline sales of the last unit are both counted', function () {
  const moves = [{ sku: 'X', outlet: 'MLK', delta: 1 }];
  const saleA = { id: 'A', outlet: 'MLK', createdAt: 't', lines: [{ sku: 'X', qty: 1 }] };
  const saleB = { id: 'B', outlet: 'MLK', createdAt: 't', lines: [{ sku: 'X', qty: 1 }] };
  const all = moves.concat(core.saleMovements(saleA), core.saleMovements(saleB));
  assert.equal(core.stockLevels(all)['X|MLK'], -1);
});

test('refund uses the promotion price actually paid', function () {
  const sale = { lines: [{ sku: 'BG-TOTE-TAN', qty: 2, net: 526.4 }] };
  assert.equal(core.refundFor(sale, 'BG-TOTE-TAN', 1), 263.2);
  assert.throws(function () { core.refundFor(sale, 'BG-TOTE-TAN', 3); }, /not valid/);
});
