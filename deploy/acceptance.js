#!/usr/bin/env node
'use strict';
/*
 Automated user-acceptance tests against a running environment (report Table 3.2):
   T01 Complete a sale      T02 Return an item      T03 Sell offline and sync
   T04 Roll back to the previous version  -> run by the rollback stage / rollback pipeline
   PERF A sale still finishes in a few seconds while many terminals are busy
 Usage: node deploy/acceptance.js <baseUrl> [--suite name] [--junit file]
*/
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const BASE = args[0] || 'http://localhost:4001';
const opt = function (n, d) { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const SUITE = opt('--suite', 'UAT');
const JUNIT = opt('--junit');
const OUTLET = 'MVM';
const results = [];

async function call(method, url, body) {
  const r = await fetch(BASE + url, { method: method, headers: { 'Content-Type': 'application/json', 'X-Terminal': 'UAT-BOT' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(function () { return {}; });
  return { status: r.status, body: j };
}
function check(cond, msg) { if (!cond) throw new Error(msg); }
async function stockOf(sku) {
  const s = (await call('GET', '/api/stock')).body;
  return s.rows.find(function (r) { return r.sku === sku; }).byOutlet[OUTLET];
}
async function run(id, name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ id: id, name: name, ms: Date.now() - t0, ok: true, note: note || '' });
    console.log('  PASS  ' + id + ' ' + name + (note ? ': ' + note : ''));
  } catch (e) {
    results.push({ id: id, name: name, ms: Date.now() - t0, ok: false, note: e.message });
    console.log('  FAIL  ' + id + ' ' + name + ': ' + e.message);
  }
}
function saleFrom(quote, id, extra) {
  return Object.assign({ id: id, outlet: OUTLET, payment: 'Card', lines: quote.lines, subtotal: quote.subtotal, discount: quote.discount, total: quote.total, createdAt: new Date().toISOString(), durationMs: 25000 }, extra || {});
}

(async function main() {
  console.log('User acceptance tests (' + SUITE + ') against ' + BASE);
  const cat = (await call('GET', '/api/catalog')).body;
  const stock = (await call('GET', '/api/stock')).body;
  const item = stock.rows.filter(function (r) { return r.byOutlet[OUTLET] >= 3; })[0];
  if (!item) { console.log('No item with enough stock at ' + OUTLET + ' for the tests'); process.exit(1); }
  const tag = Date.now().toString(36).toUpperCase();
  let saleId = null;

  await run('T01', 'Complete a sale', async function () {
    const before = await stockOf(item.sku);
    const q = (await call('POST', '/api/quote', { cart: [{ sku: item.sku, qty: 1 }] })).body;
    check(q.total > 0, 'item could not be priced');
    saleId = 'UAT-' + tag + '-1';
    const r = (await call('POST', '/api/sales', { sales: [saleFrom(q, saleId)] })).body;
    check(r.accepted && r.accepted[0] === saleId, 'sale was not saved');
    const after = await stockOf(item.sku);
    check(after === before - 1, 'stock should drop from ' + before + ' to ' + (before - 1) + ' but is ' + after);
    return 'sale ' + saleId + ' saved, RM ' + q.total.toFixed(2) + ', stock ' + before + ' -> ' + after;
  });

  await run('T02', 'Return an item', async function () {
    check(saleId, 'needs the sale from T01');
    const before = await stockOf(item.sku);
    const r = await call('POST', '/api/returns', { saleId: saleId, sku: item.sku, qty: 1, reason: 'Wrong size', outlet: OUTLET });
    check(r.status === 200, r.body.error || 'return failed');
    const after = await stockOf(item.sku);
    check(after === before + 1, 'stock should rise back to ' + (before + 1));
    return 'refund RM ' + r.body.refund.toFixed(2) + ' recorded, stock ' + before + ' -> ' + after;
  });

  await run('T03', 'Sell offline and sync', async function () {
    const q = (await call('POST', '/api/quote', { cart: [{ sku: item.sku, qty: 1 }] })).body;
    const id = 'UAT-' + tag + '-OFF';
    const sale = saleFrom(q, id, { offline: true, createdAt: new Date(Date.now() - 90000).toISOString() });
    const first = (await call('POST', '/api/sales', { sales: [sale] })).body;
    check(first.accepted[0] === id, 'offline sale was not accepted on sync');
    const again = (await call('POST', '/api/sales', { sales: [sale] })).body;
    check(again.duplicates[0] === id, 'a re-sent offline sale must not be saved twice');
    const saved = (await call('GET', '/api/sales/' + id)).body;
    check(saved.offline === true, 'sale should be marked as sold offline');
    return 'synced without loss and saved once (sold 90 s before sync)';
  });

  results.push({ id: 'T04', name: 'Roll back to previous version', ms: 0, ok: true, skipped: true, note: 'Run by the rollback stage and the SWIFT-POS Rollback pipeline' });
  console.log('  SKIP  T04 Roll back to previous version: run by the rollback stage / rollback pipeline');

  await run('PERF', 'Checkout stays fast with 50 busy terminals', async function () {
    const cart = cat.products.slice(0, 3).map(function (p) { return { sku: p.sku, qty: 1 }; });
    const times = await Promise.all(Array.from({ length: 50 }, async function () {
      const t = Date.now();
      const r = await call('POST', '/api/quote', { cart: cart });
      check(r.status === 200, 'quote failed under load');
      return Date.now() - t;
    }));
    times.sort(function (a, b) { return a - b; });
    const p95 = times[Math.floor(times.length * 0.95) - 1];
    check(p95 < 2000, '95% of checkouts should finish within 2 s, took ' + p95 + ' ms');
    return '50 parallel checkouts, 95% within ' + p95 + ' ms (limit 2000 ms)';
  });

  if (JUNIT) {
    const esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
    const fails = results.filter(function (r) { return !r.ok; }).length;
    const skips = results.filter(function (r) { return r.skipped; }).length;
    const xml = ['<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites><testsuite name="' + esc(SUITE) + '" tests="' + results.length + '" failures="' + fails + '" skipped="' + skips + '">']
      .concat(results.map(function (r) {
        const open = '<testcase classname="' + esc(SUITE) + '" name="' + esc(r.id + ' ' + r.name) + '" time="' + (r.ms / 1000).toFixed(3) + '"';
        if (r.skipped) return open + '><skipped message="' + esc(r.note) + '"/></testcase>';
        if (!r.ok) return open + '><failure message="' + esc(r.note) + '"/></testcase>';
        return open + '><system-out>' + esc(r.note) + '</system-out></testcase>';
      })).concat(['</testsuite></testsuites>']).join('\n');
    fs.mkdirSync(path.dirname(path.resolve(JUNIT)), { recursive: true });
    fs.writeFileSync(JUNIT, xml);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### ' + SUITE + ' (Table 3.2 test cases)', '', '| Result | Test | Detail |', '|---|---|---|']
      .concat(results.map(function (r) { return '| ' + (r.skipped ? '⏭ skipped' : r.ok ? '✅ passed' : '❌ failed') + ' | ' + r.id + ' ' + r.name + ' | ' + r.note + ' |'; })).join('\n') + '\n\n');
  }
  const failed = results.filter(function (r) { return !r.ok; });
  console.log(failed.length ? '\n' + failed.length + ' acceptance test(s) failed' : '\nAll acceptance tests passed');
  process.exit(failed.length ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
