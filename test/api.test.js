'use strict';
// Integration tests: start the real server on a spare port with a temporary database.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');

const PORT = 4599;
const BASE = 'http://127.0.0.1:' + PORT;
const dataFile = path.join(os.tmpdir(), 'swift-pos-test-' + process.pid + '.json');
let server;

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return; } catch (e) { /* not up yet */ }
    await new Promise(function (r) { setTimeout(r, 100); });
  }
  throw new Error('Server did not start');
}
function post(url, body) {
  return fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async function (r) { return { status: r.status, body: await r.json() }; });
}
function sale(id) {
  return { id: id, outlet: 'MVM', payment: 'Cash', total: 99, createdAt: new Date().toISOString(), lines: [{ sku: 'AC-BELT-BLK', qty: 1, unitPrice: 99, gross: 99, discount: 0, net: 99 }] };
}

test.before(async function () {
  server = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT), APP_ENV: 'test', DATA_FILE: dataFile }),
    stdio: 'ignore'
  });
  await waitForHealth();
});
test.after(function () {
  server.kill();
  try { fs.unlinkSync(dataFile); } catch (e) { /* ignore */ }
});

test('health check reports ok', async function () {
  const r = await (await fetch(BASE + '/health')).json();
  assert.equal(r.status, 'ok');
});

test('a synced sale is saved once, even if the terminal sends it twice', async function () {
  const first = await post('/api/sales', { sales: [sale('MVM-TEST1')] });
  const again = await post('/api/sales', { sales: [sale('MVM-TEST1')] });
  assert.deepEqual(first.body.accepted, ['MVM-TEST1']);
  assert.deepEqual(again.body.duplicates, ['MVM-TEST1']);
  const stock = await (await fetch(BASE + '/api/stock')).json();
  const belt = stock.rows.find(function (r) { return r.sku === 'AC-BELT-BLK'; });
  assert.equal(belt.byOutlet.MVM, 6); // opening 7 minus one sale
});

test('a sale whose total does not match its items is rejected', async function () {
  const bad = sale('MVM-TEST2'); bad.total = 1;
  const r = await post('/api/sales', { sales: [bad] });
  assert.equal(r.body.rejected.length, 1);
});

test('cannot return more than was bought', async function () {
  const r = await post('/api/returns', { saleId: 'MVM-TEST1', sku: 'AC-BELT-BLK', qty: 2, reason: 'Wrong size' });
  assert.equal(r.status, 400);
});

test('return puts the item back in stock', async function () {
  const r = await post('/api/returns', { saleId: 'MVM-TEST1', sku: 'AC-BELT-BLK', qty: 1, reason: 'Wrong size' });
  assert.equal(r.status, 200);
  assert.equal(r.body.refund, 99);
  const stock = await (await fetch(BASE + '/api/stock')).json();
  assert.equal(stock.rows.find(function (x) { return x.sku === 'AC-BELT-BLK'; }).byOutlet.MVM, 7);
});

test('transfer fails when the source outlet does not have enough stock', async function () {
  const r = await post('/api/transfers', { sku: 'SH-LOAF-BLK-39', from: 'MLK', to: 'MVM', qty: 50 });
  assert.equal(r.status, 409);
});
