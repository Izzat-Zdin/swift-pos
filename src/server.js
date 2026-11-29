'use strict';
// SWIFT-POS cloud API + web server (no external dependencies).
const http = require('http');
const fs = require('fs');
const path = require('path');
const core = require('./core');
const seed = require('./seed');

const ROOT = path.join(__dirname, '..');
const pkg = readJson(path.join(ROOT, 'package.json'), { version: '0.0.0' });
// On Vercel: Preview deployments act as STAGING, Production deployments as PRODUCTION.
const ON_VERCEL = !!process.env.VERCEL;
const VERCEL_ENVS = { preview: 'staging', production: 'production', development: 'development' };
const build = readJson(path.join(ROOT, 'BUILD.json'), {
  commit: ON_VERCEL ? 'vercel ' + (process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || '').slice(0, 12) : 'working tree',
  builtAt: null
});
const APP_ENV = process.env.APP_ENV || (ON_VERCEL ? VERCEL_ENVS[process.env.VERCEL_ENV] || 'staging' : 'development');

// Configuration lives outside the code: each environment has its own file.
const CONFIG_FILE = process.env.CONFIG_FILE || path.join(ROOT, 'config', APP_ENV + '.json');
const config = Object.assign(
  { port: 3000, label: 'DEVELOPMENT', color: '#2F5F9E', lowStockThreshold: 2 },
  readJson(CONFIG_FILE, {})
);
const PORT = Number(process.env.PORT || config.port);
// Vercel functions can only write to /tmp, which is temporary (reset when the function goes cold).
const DATA_FILE = process.env.DATA_FILE || (ON_VERCEL ? path.join('/tmp', 'swift-pos-' + APP_ENV + '.json') : path.join(ROOT, 'data', APP_ENV + '.json'));
const AUDIT_FILE = process.env.AUDIT_FILE || path.join(path.dirname(DATA_FILE), 'audit.log');
const STARTED = Date.now();

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

// ---------- database (a JSON file per environment) ----------
function saveDb(data) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, DATA_FILE);
}
let db = readJson(DATA_FILE, null);
if (!db) { db = seed.create(); saveDb(db); }
['members', 'sales', 'returns', 'transfers', 'movements', 'promotions'].forEach(function (k) { if (!Array.isArray(db[k])) db[k] = []; });

// ---------- audit log: who did what, when (Section 4.3) ----------
function audit(req, action, detail) {
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(), env: APP_ENV, action: action,
      terminal: (req && req.headers['x-terminal']) || 'api',
      ip: (req && req.socket && req.socket.remoteAddress) || '', detail: detail
    });
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AUDIT_FILE, line + '\n');
  } catch (e) { /* auditing must never stop a sale */ }
}

// ---------- monitoring counters (Section 4.4) ----------
const counters = { requests: 0, serverErrors: 0 };

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function bad(msg) { return new HttpError(400, msg); }

// Security headers on every response (OWASP Top 10 hardening, Section 4.3).
function secure(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}
function sendJson(res, status, body) {
  if (status >= 500) counters.serverErrors++;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  // Vercel may have already read the body into req.body.
  if (ON_VERCEL && req.body !== undefined) {
    const b = req.body;
    if (b === null || b === '') return Promise.resolve({});
    if (Buffer.isBuffer(b) || typeof b === 'string') {
      try { return Promise.resolve(JSON.parse(b.toString())); } catch (e) { return Promise.reject(bad('Body is not valid JSON')); }
    }
    return Promise.resolve(b);
  }
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size <= 1e6) chunks.push(c);   // keep reading (and discarding) so the client still gets a clean 413
    });
    req.on('end', function () {
      if (size > 1e6) return reject(new HttpError(413, 'Request too large'));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(bad('Body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}
function product(sku) { return db.products.find(function (p) { return p.sku === sku; }); }
function outlet(id) { return db.outlets.find(function (o) { return o.id === id; }); }
function stockAt(sku, outletId) { return core.stockLevels(db.movements)[sku + '|' + outletId] || 0; }
function now() { return new Date().toISOString(); }
function returnedQty(saleId) {
  const map = {};
  db.returns.filter(function (r) { return r.saleId === saleId; })
    .forEach(function (r) { map[r.sku] = (map[r.sku] || 0) + r.qty; });
  return map;
}
function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.indexOf('60') === 0) d = d.slice(1);   // +6012... -> 012...
  return d;
}
function findMember(phone) {
  const n = normPhone(phone);
  return n ? db.members.find(function (m) { return m.phone === n; }) : null;
}
function avg(list) { return list.length ? list.reduce(function (a, b) { return a + b; }, 0) / list.length : null; }
function round1(n) { return n == null ? null : Math.round(n * 10) / 10; }

// ---------- handlers ----------
function health() {
  // Smoke test: the database is loaded and a sample sale can be priced with the live promotion rules.
  if (!db.products.length) throw new Error('No products loaded');
  const sample = core.priceCart([{ sku: db.products[0].sku, qty: 1 }], db.products, db.promotions);
  if (!(sample.total > 0)) throw new Error('Pricing check failed');
  return {
    status: 'ok', env: APP_ENV, version: pkg.version, uptimeSec: Math.round((Date.now() - STARTED) / 1000),
    checks: { database: 'ok', pricing: 'ok', products: db.products.length }
  };
}

function info() {
  return {
    env: APP_ENV, label: config.label, color: config.color, version: pkg.version,
    commit: build.commit, builtAt: build.builtAt, releaseNotes: pkg.releaseNotes || ''
  };
}

function catalog() {
  return { outlets: db.outlets, products: db.products, promotions: db.promotions };
}

// The four service measures from Section 4.4 plus data totals used to verify a migration.
function metrics() {
  const timed = db.sales.filter(function (s) { return s.durationMs > 0; }).map(function (s) { return s.durationMs / 1000; });
  const delays = db.sales.filter(function (s) { return s.offline; })
    .map(function (s) { return (Date.parse(s.syncedAt) - Date.parse(s.createdAt)) / 1000; })
    .filter(function (n) { return n >= 0; });
  const levels = core.stockLevels(db.movements);
  const values = Object.keys(levels).map(function (k) { return levels[k]; });
  return {
    env: APP_ENV, version: pkg.version, startedAt: new Date(STARTED).toISOString(),
    kpi: {
      uptimeSec: Math.round((Date.now() - STARTED) / 1000),
      avgSaleSeconds: round1(avg(timed)),
      avgSyncDelaySeconds: round1(avg(delays)),
      maxSyncDelaySeconds: delays.length ? round1(Math.max.apply(null, delays)) : null,
      serverErrorRatePercent: counters.requests ? Math.round(counters.serverErrors / counters.requests * 10000) / 100 : 0
    },
    counts: {
      products: db.products.length, outlets: db.outlets.length, members: db.members.length,
      memberPoints: db.members.reduce(function (t, m) { return t + (m.points || 0); }, 0),
      stockUnits: values.reduce(function (a, b) { return a + b; }, 0),
      negativeStockLines: values.filter(function (q) { return q < 0; }).length,
      sales: db.sales.length, offlineSales: delays.length, returns: db.returns.length,
      requests: counters.requests, serverErrors: counters.serverErrors
    }
  };
}

function memberLookup(phone) {
  const m = findMember(phone);
  if (!m) return { found: false };
  // Data minimisation (PDPA): only what the cashier needs.
  return { found: true, name: String(m.name).split(' ')[0], tier: m.tier, points: m.points };
}

function acceptSales(req, body) {
  const incoming = Array.isArray(body.sales) ? body.sales : [body];
  const result = { accepted: [], duplicates: [], rejected: [] };
  incoming.forEach(function (s) {
    try {
      if (!s || typeof s.id !== 'string' || !s.id) throw new Error('Missing receipt number');
      if (db.sales.some(function (x) { return x.id === s.id; })) { result.duplicates.push(s.id); return; }
      if (!outlet(s.outlet)) throw new Error('Unknown outlet');
      if (!Array.isArray(s.lines) || !s.lines.length) throw new Error('Sale has no items');
      const lines = s.lines.map(function (l) {
        const p = product(l.sku);
        if (!p) throw new Error('Unknown SKU ' + l.sku);
        if (!Number.isInteger(l.qty) || l.qty <= 0) throw new Error('Bad quantity for ' + l.sku);
        const net = Number(l.net);
        if (!(net >= 0)) throw new Error('Bad amount for ' + l.sku);
        return { sku: l.sku, name: p.name, qty: l.qty, unitPrice: Number(l.unitPrice), gross: Number(l.gross), discount: Number(l.discount) || 0, rule: l.rule || null, net: net };
      });
      const total = core.round2(lines.reduce(function (t, l) { return t + l.net; }, 0));
      if (Math.abs(total - Number(s.total)) > 0.01) throw new Error('Total does not match the items');
      const duration = Number(s.durationMs);
      const sale = {
        id: s.id, outlet: s.outlet, member: s.member || null, payment: s.payment || 'Cash',
        lines: lines, subtotal: core.round2(lines.reduce(function (t, l) { return t + l.gross; }, 0)),
        discount: core.round2(lines.reduce(function (t, l) { return t + l.discount; }, 0)), total: total,
        offline: !!s.offline, createdAt: s.createdAt || now(), syncedAt: now(),
        durationMs: duration > 0 && duration < 3600000 ? Math.round(duration) : null,
        pointsEarned: 0
      };
      const member = findMember(sale.member);
      if (member) { sale.pointsEarned = Math.floor(total); member.points += sale.pointsEarned; }
      db.sales.push(sale);
      Array.prototype.push.apply(db.movements, core.saleMovements(sale));
      result.accepted.push(sale.id);
      audit(req, sale.offline ? 'SALE_SYNCED_FROM_OFFLINE' : 'SALE', { id: sale.id, outlet: sale.outlet, total: sale.total });
    } catch (e) {
      result.rejected.push({ id: s && s.id, error: e.message });
    }
  });
  if (result.accepted.length) saveDb(db);
  return result;
}

function getSale(id) {
  const sale = db.sales.find(function (s) { return s.id.toUpperCase() === String(id).toUpperCase(); });
  if (!sale) throw new HttpError(404, 'Receipt not found. If it was sold offline, sync that terminal first.');
  return Object.assign({}, sale, { returned: returnedQty(sale.id) });
}

function createReturn(req, body) {
  const sale = getSale(body.saleId);
  const qty = Number(body.qty);
  if (!body.reason) throw bad('Choose a reason for the return');
  const already = sale.returned[body.sku] || 0;
  const line = sale.lines.find(function (l) { return l.sku === body.sku; });
  if (!line) throw bad('Item is not in the original sale');
  if (!Number.isInteger(qty) || qty <= 0 || qty > line.qty - already) throw bad('Only ' + (line.qty - already) + ' of this item can still be returned');
  const refund = core.refundFor(sale, body.sku, qty);
  const at = outlet(body.outlet) ? body.outlet : sale.outlet;
  const id = 'RX' + (db.returns.length + 1001);
  const rec = { id: id, saleId: sale.id, sku: body.sku, qty: qty, reason: body.reason, refund: refund, outlet: at, createdAt: now(), exchange: null, balance: -refund };
  if (body.exchangeSku) {
    const p = product(body.exchangeSku);
    if (!p) throw bad('Unknown exchange item');
    if (stockAt(p.sku, at) < qty) throw bad('Not enough ' + p.name + ' in stock at this outlet for the exchange');
    const priced = core.priceCart([{ sku: p.sku, qty: qty }], db.products, db.promotions, { member: !!sale.member });
    rec.exchange = { sku: p.sku, name: p.name, qty: qty, price: priced.total };
    rec.balance = core.round2(priced.total - refund);
  }
  db.movements.push({ sku: body.sku, outlet: at, delta: qty, type: 'RETURN', ref: id, at: rec.createdAt });
  if (rec.exchange) db.movements.push({ sku: rec.exchange.sku, outlet: at, delta: -qty, type: 'EXCHANGE', ref: id, at: rec.createdAt });
  db.returns.push(rec);
  saveDb(db);
  audit(req, 'RETURN', { id: id, saleId: sale.id, sku: body.sku, qty: qty, refund: refund });
  return rec;
}

function stock() {
  const levels = core.stockLevels(db.movements);
  const threshold = config.lowStockThreshold;
  const alerts = [];
  const rows = db.products.map(function (p) {
    const byOutlet = {};
    let total = 0;
    db.outlets.forEach(function (o) {
      const q = levels[p.sku + '|' + o.id] || 0;
      byOutlet[o.id] = q;
      total += q;
      if (q < 0) alerts.push({ type: 'negative', sku: p.sku, name: p.name, outlet: o.id, qty: q });
      else if (q === 0) alerts.push({ type: 'out', sku: p.sku, name: p.name, outlet: o.id, qty: q });
      else if (q <= threshold) alerts.push({ type: 'low', sku: p.sku, name: p.name, outlet: o.id, qty: q });
    });
    return { sku: p.sku, name: p.name, category: p.category, byOutlet: byOutlet, total: total };
  });
  const order = { negative: 0, out: 1, low: 2 };
  alerts.sort(function (a, b) { return order[a.type] - order[b.type]; });
  return { outlets: db.outlets, rows: rows, alerts: alerts, threshold: threshold, movements: db.movements.slice(-15).reverse() };
}

function createTransfer(req, body) {
  const qty = Number(body.qty);
  if (!product(body.sku)) throw bad('Choose an item');
  if (!outlet(body.from) || !outlet(body.to) || body.from === body.to) throw bad('Choose two different outlets');
  if (!Number.isInteger(qty) || qty <= 0) throw bad('Quantity must be a whole number above zero');
  if (stockAt(body.sku, body.from) < qty) throw new HttpError(409, 'Not enough stock at ' + body.from);
  const id = 'TR' + (db.transfers.length + 1001);
  const at = now();
  db.transfers.push({ id: id, sku: body.sku, from: body.from, to: body.to, qty: qty, createdAt: at });
  db.movements.push({ sku: body.sku, outlet: body.from, delta: -qty, type: 'TRANSFER OUT', ref: id, at: at });
  db.movements.push({ sku: body.sku, outlet: body.to, delta: qty, type: 'TRANSFER IN', ref: id, at: at });
  saveDb(db);
  audit(req, 'TRANSFER', { id: id, sku: body.sku, from: body.from, to: body.to, qty: qty });
  return { id: id };
}

function createPromotion(req, body) {
  const name = String(body.name || '').trim();
  if (!name) throw bad('Give the promotion a name');
  const reward = body.reward || {};
  const value = Number(reward.value);
  if (reward.type === 'percent' && !(value > 0 && value <= 90)) throw bad('Percent must be between 1 and 90');
  if (reward.type === 'amount' && !(value > 0)) throw bad('Amount must be above zero');
  if (reward.type !== 'percent' && reward.type !== 'amount') throw bad('Choose a reward type');
  const c = body.condition || {};
  const condition = {};
  if (c.category) condition.category = String(c.category);
  if (c.sku) { if (!product(c.sku)) throw bad('Unknown item'); condition.sku = c.sku; }
  if (Number(c.minQty) > 1) condition.minQty = Math.floor(Number(c.minQty));
  if (c.memberOnly) condition.memberOnly = true;
  const rule = {
    id: 'P' + (db.promotions.length + 1), name: name, active: true, condition: condition,
    reward: { type: reward.type, value: value },
    startDate: body.startDate || undefined, endDate: body.endDate || undefined
  };
  db.promotions.push(rule);
  saveDb(db);
  audit(req, 'PROMOTION_CREATED', { id: rule.id, name: rule.name });
  return rule;
}

function togglePromotion(req, id) {
  const rule = db.promotions.find(function (p) { return p.id === id; });
  if (!rule) throw new HttpError(404, 'Promotion not found');
  rule.active = !rule.active;
  saveDb(db);
  audit(req, rule.active ? 'PROMOTION_ON' : 'PROMOTION_OFF', { id: rule.id, name: rule.name });
  return rule;
}

// ---------- static files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
function serveStatic(res, pathname) {
  let file;
  if (pathname === '/core.js') file = path.join(__dirname, 'core.js');
  else {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const base = path.join(ROOT, 'public');
    file = path.normalize(path.join(base, rel));
    if (file !== base && !file.startsWith(base + path.sep)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Forbidden'); }
  }
  fs.readFile(file, function (err, data) {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// ---------- router ----------
async function route(req, res) {
  counters.requests++;
  secure(res);
  const url = new URL(req.url, 'http://localhost');
  let p = url.pathname;
  // On Vercel every path is rewritten to the single function as /api/index?__path=<original path>.
  if ((p === '/api/index' || p === '/api/index.js') && url.searchParams.has('__path')) p = '/' + url.searchParams.get('__path');
  const m = req.method;
  try {
    if (m === 'GET' && p === '/health') return sendJson(res, 200, health());
    if (m === 'GET' && p === '/api/info') return sendJson(res, 200, info());
    if (m === 'GET' && p === '/api/metrics') return sendJson(res, 200, metrics());
    if (m === 'GET' && p === '/api/catalog') return sendJson(res, 200, catalog());
    if (m === 'GET' && p === '/api/members/lookup') return sendJson(res, 200, memberLookup(url.searchParams.get('phone')));
    if (m === 'POST' && p === '/api/quote') {
      const b = await readBody(req);
      return sendJson(res, 200, core.priceCart(b.cart || [], db.products, db.promotions, { member: !!b.member }));
    }
    if (m === 'POST' && p === '/api/sales') return sendJson(res, 200, acceptSales(req, await readBody(req)));
    if (m === 'GET' && p === '/api/sales') {
      const o = url.searchParams.get('outlet');
      const list = db.sales.filter(function (s) { return !o || s.outlet === o; }).slice(-30).reverse();
      return sendJson(res, 200, list);
    }
    if (m === 'GET' && p.startsWith('/api/sales/')) return sendJson(res, 200, getSale(decodeURIComponent(p.slice(11))));
    if (m === 'POST' && p === '/api/returns') return sendJson(res, 200, createReturn(req, await readBody(req)));
    if (m === 'GET' && p === '/api/stock') return sendJson(res, 200, stock());
    if (m === 'POST' && p === '/api/transfers') return sendJson(res, 200, createTransfer(req, await readBody(req)));
    if (m === 'POST' && p === '/api/promotions') return sendJson(res, 200, createPromotion(req, await readBody(req)));
    const t = p.match(/^\/api\/promotions\/([^/]+)\/toggle$/);
    if (m === 'POST' && t) return sendJson(res, 200, togglePromotion(req, t[1]));
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
    if (m === 'GET') return serveStatic(res, p);
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    const status = e.status || (e instanceof Error && /SKU|Quantity/.test(e.message) ? 400 : 500);
    if (status >= 500) console.error('[' + now() + '] ' + (e.stack || e));
    // Never leak internal details (stack traces, paths) to the client.
    sendJson(res, status, { error: status >= 500 ? 'Server error' : e.message });
  }
}

// Used by Vercel as the serverless function.
module.exports = route;
module.exports.handler = route;

// Run as a normal long-lived server locally and in the deploy pipeline.
if (require.main === module) {
  const server = http.createServer(route);
  server.listen(PORT, function () {
    console.log('[' + now() + '] SWIFT-POS v' + pkg.version + ' (' + APP_ENV + ') listening on http://localhost:' + PORT);
  });
  process.on('SIGTERM', function () { server.close(function () { process.exit(0); }); });
}
