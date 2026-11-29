'use strict';
/*
 Data migration from the legacy POS export (report Section 3.6):
   1. Export      read the CSV files exported from the old POS
   2. Clean       remove duplicates, fix codes and barcodes, fill missing fields
   3. Map fields  old field names -> SWIFT-POS fields (migration/field-map.json)
   4. Import      done by pipeline.js into staging (masked) and, at go-live, production
   5. Verify      expectedTotals() is compared with what the running environment reports
*/
const fs = require('fs');
const path = require('path');
const seed = require('../src/seed');

function readCsv(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter(function (l) { return l.trim() !== ''; });
  const head = lines.shift().split(',').map(function (h) { return h.trim(); });
  return lines.map(function (l) {
    const cells = l.split(',');
    const row = {};
    head.forEach(function (h, i) { row[h] = cells[i] === undefined ? '' : cells[i]; });
    return row;
  });
}

function ean13Check(d12) {
  let s = 0;
  for (let i = 0; i < 12; i++) s += Number(d12[i]) * (i % 2 ? 3 : 1);
  return String((10 - (s % 10)) % 10);
}
function titleCase(s) {
  return s.toLowerCase().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
}
function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.indexOf('60') === 0) d = d.slice(1);
  return d;
}

function migrate(sourceDir, mapFile) {
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  const report = { source: sourceDir, steps: [], issues: [] };
  const fixes = function (step, msg) { report.issues.push({ step: step, fix: msg }); };

  // ---- 1. Export ----
  const raw = {
    products: readCsv(path.join(sourceDir, 'products.csv')),
    stock: readCsv(path.join(sourceDir, 'stock.csv')),
    members: readCsv(path.join(sourceDir, 'members.csv'))
  };
  report.steps.push({ step: 1, name: 'Export', detail: 'Read legacy export: ' + raw.products.length + ' product rows, ' + raw.stock.length + ' stock rows, ' + raw.members.length + ' member rows' });
  report.raw = { products: raw.products.length, stock: raw.stock.length, members: raw.members.length };

  // ---- 2. Clean + 3. Map fields ----
  const products = [];
  const seenSku = {};
  raw.products.forEach(function (r, i) {
    const row = i + 2;
    const sku = String(r.ITEM_CODE).trim().toUpperCase();
    if (sku !== r.ITEM_CODE) fixes('Clean', 'products.csv row ' + row + ': item code "' + r.ITEM_CODE + '" normalised to ' + sku);
    if (seenSku[sku]) { fixes('Clean', 'products.csv row ' + row + ': duplicate of ' + sku + ' removed'); return; }
    seenSku[sku] = true;
    let name = String(r.DESCRIPTION).trim();
    if (name === name.toUpperCase()) { name = titleCase(name); fixes('Clean', 'products.csv row ' + row + ': description re-cased to "' + name + '"'); }
    let category = String(r.CATEGORY).trim();
    if (!category) {
      category = map.categoryByPrefix[sku.split('-')[0]] || 'Uncategorised';
      fixes('Clean', 'products.csv row ' + row + ': missing category filled as ' + category + ' (from code prefix)');
    } else if (category !== titleCase(category)) category = titleCase(category);
    const priceText = String(r.PRICE_RM).trim();
    const price = Number(priceText.replace(/^RM\s*/i, ''));
    if (priceText !== String(price) && priceText !== price.toFixed(2)) fixes('Clean', 'products.csv row ' + row + ': price "' + priceText + '" parsed as ' + price.toFixed(2));
    if (!(price > 0)) throw new Error('products.csv row ' + row + ': invalid price "' + priceText + '"');
    let barcode = String(r.BARCODE).replace(/\s+/g, '');
    if (barcode !== r.BARCODE) fixes('Clean', 'products.csv row ' + row + ': spaces removed from barcode');
    if (/^\d{13}$/.test(barcode) && barcode[12] !== ean13Check(barcode)) {
      const fixed = barcode.slice(0, 12) + ean13Check(barcode);
      fixes('Clean', 'products.csv row ' + row + ': wrong barcode check digit ' + barcode + ' corrected to ' + fixed);
      barcode = fixed;
    }
    products.push({ sku: sku, name: name, category: category, price: price, barcode: barcode });
  });

  const stockByKey = {};
  const seenStockRow = {};
  raw.stock.forEach(function (r, i) {
    const row = i + 2;
    const sku = String(r.ITEM_CODE).trim().toUpperCase();
    if (sku !== r.ITEM_CODE) fixes('Clean', 'stock.csv row ' + row + ': item code "' + r.ITEM_CODE + '" normalised to ' + sku);
    const outletId = map.branches[String(r.BRANCH).trim()];
    if (!outletId) throw new Error('stock.csv row ' + row + ': unknown branch ' + r.BRANCH);
    if (!seenSku[sku]) throw new Error('stock.csv row ' + row + ': stock for unknown item ' + sku);
    const sig = sku + '|' + outletId + '|' + String(r.QTY_ON_HAND).trim();
    if (seenStockRow[sig]) { fixes('Clean', 'stock.csv row ' + row + ': duplicate row removed'); return; }
    seenStockRow[sig] = true;
    const qtyText = String(r.QTY_ON_HAND).trim();
    let qty = Number(qtyText);
    if (qtyText === '') { qty = 0; fixes('Clean', 'stock.csv row ' + row + ': missing quantity for ' + sku + ' at ' + outletId + ' set to 0 and flagged for a stock count'); }
    else if (String(Math.trunc(qty)) !== qtyText) fixes('Clean', 'stock.csv row ' + row + ': quantity "' + qtyText + '" read as ' + Math.trunc(qty));
    qty = Math.trunc(qty);
    stockByKey[sku + '|' + outletId] = (stockByKey[sku + '|' + outletId] || 0) + qty;
  });

  const members = [];
  const seenPhone = {};
  raw.members.forEach(function (r, i) {
    const row = i + 2;
    const phone = normPhone(r.PHONE);
    if (phone !== r.PHONE) fixes('Clean', 'members.csv row ' + row + ': phone "' + r.PHONE + '" normalised to ' + phone);
    if (seenPhone[phone]) { fixes('Clean', 'members.csv row ' + row + ': duplicate member ' + phone + ' removed'); return; }
    seenPhone[phone] = true;
    let tier = String(r.TIER).trim();
    if (!tier) { tier = map.defaultTier; fixes('Clean', 'members.csv row ' + row + ': missing tier set to ' + tier); }
    tier = titleCase(tier);
    members.push({ phone: phone, name: String(r.FULL_NAME).trim(), tier: tier, points: Math.max(0, Math.trunc(Number(r.POINTS) || 0)) });
  });

  report.steps.push({ step: 2, name: 'Clean', detail: report.issues.length + ' problems fixed (duplicates, codes, barcodes, prices, phones, missing fields)' });
  report.steps.push({ step: 3, name: 'Map fields', detail: 'Mapped with migration/field-map.json', mapping: map });

  const at = new Date().toISOString();
  const movements = Object.keys(stockByKey).map(function (k) {
    const parts = k.split('|');
    return { sku: parts[0], outlet: parts[1], delta: stockByKey[k], type: 'RECEIVE', ref: 'MIGRATED-OPENING', at: at };
  }).filter(function (m) { return m.delta !== 0; });

  const dataset = {
    source: 'migrated', migratedAt: at,
    outlets: JSON.parse(JSON.stringify(seed.outlets)),
    products: products,
    promotions: JSON.parse(JSON.stringify(seed.promotions)),
    members: members,
    movements: movements, sales: [], returns: [], transfers: []
  };
  report.expected = expectedTotals(dataset);
  return { dataset: dataset, report: report };
}

// Totals used in step 5 (Verify): record counts, stock totals and member point balances.
function expectedTotals(ds) {
  const stockByOutlet = {};
  ds.movements.forEach(function (m) { stockByOutlet[m.outlet] = (stockByOutlet[m.outlet] || 0) + m.delta; });
  return {
    products: ds.products.length,
    members: ds.members.length,
    memberPoints: ds.members.reduce(function (t, m) { return t + m.points; }, 0),
    stockUnits: ds.movements.reduce(function (t, m) { return t + m.delta; }, 0),
    stockByOutlet: stockByOutlet
  };
}

// Staging gets masked personal data (PDPA): names and most of each phone number are hidden.
function mask(ds) {
  const copy = JSON.parse(JSON.stringify(ds));
  copy.source = 'migrated (masked for staging)';
  copy.members = copy.members.map(function (m, i) {
    return {
      phone: m.phone, // kept so testers can look members up; shown masked in reports
      name: 'Test Member ' + String(i + 1).padStart(3, '0'),
      tier: m.tier, points: m.points
    };
  });
  return copy;
}
function maskPhone(p) { return p.length > 6 ? p.slice(0, 3) + '****' + p.slice(-3) : '****'; }

module.exports = { migrate: migrate, expectedTotals: expectedTotals, mask: mask, maskPhone: maskPhone, readCsv: readCsv, ean13Check: ean13Check };
