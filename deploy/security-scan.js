#!/usr/bin/env node
'use strict';
/*
 Security scan run by CI on every change (report Sections 3.4 and 4.3, OWASP Top 10).
   S1 Dependencies         known-vulnerable third-party packages
   S2 Secrets              passwords, keys or tokens written into the code
   S3 Security headers     OWASP A05 Security Misconfiguration
   S4 Input validation     OWASP A03/A04: bad JSON, oversized requests, unknown items
   S5 Path traversal       OWASP A01 Broken Access Control
   S6 Error handling       no stack traces or file paths leaked to users
   S7 Data minimisation    PDPA: member lookup returns only what the cashier needs
 Usage: node deploy/security-scan.js [--junit file]
*/
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const JUNIT = args.indexOf('--junit') >= 0 ? args[args.indexOf('--junit') + 1] : null;
const PORT = 4598;
const results = [];

function record(id, name, ok, note) {
  results.push({ id: id, name: name, ok: ok, note: note });
  console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + id + ' ' + name + ': ' + note);
}
function walk(dir, out) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
    if (['node_modules', '.git', 'test-results'].indexOf(e.name) >= 0) return;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  });
  return out;
}
// Raw HTTP so the request path is sent exactly as written (fetch would clean up "../").
function raw(method, p, body, headers) {
  return new Promise(function (resolve, reject) {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: method, path: p, headers: headers || {} }, function (res) {
      let data = '';
      res.on('data', function (c) { data += c; });
      res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: data }); });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async function main() {
  console.log('Security scan');

  // S1 dependencies
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const deps = Object.keys(Object.assign({}, pkg.dependencies, pkg.devDependencies));
  if (!deps.length) record('S1', 'Dependency audit', true, 'no third-party packages, so no known vulnerable dependencies');
  else {
    const a = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['audit', '--audit-level=high'], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
    record('S1', 'Dependency audit', a.status === 0, a.status === 0 ? 'npm audit found no high or critical issues' : 'npm audit reported vulnerabilities');
  }

  // S2 secrets
  const pattern = /(password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*['"][^'"\s]{8,}['"]|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}/i;
  const files = walk(ROOT, []).filter(function (f) { return /\.(js|json|yml|yaml|ps1|md|html|css|csv)$/i.test(f) && f !== __filename; });
  const hits = files.filter(function (f) { return pattern.test(fs.readFileSync(f, 'utf8')); });
  record('S2', 'Secret scan', hits.length === 0, hits.length ? 'possible secrets in ' + hits.map(function (f) { return path.relative(ROOT, f); }).join(', ') : files.length + ' files checked, no passwords, keys or tokens in the code');

  // Start a throw-away server for the runtime checks.
  const dataFile = path.join(os.tmpdir(), 'swift-pos-security-' + process.pid + '.json');
  const server = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT), APP_ENV: 'security-scan', DATA_FILE: dataFile, AUDIT_FILE: dataFile + '.audit' }), stdio: 'ignore'
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { try { up = (await raw('GET', '/health')).status === 200; } catch (e) { await new Promise(function (r) { setTimeout(r, 100); }); } }
    if (!up) throw new Error('test server did not start');

    // S3 headers
    const r = await raw('GET', '/');
    const need = ['x-content-type-options', 'x-frame-options', 'content-security-policy', 'referrer-policy'];
    const missing = need.filter(function (h) { return !r.headers[h]; });
    record('S3', 'Security headers', missing.length === 0, missing.length ? 'missing ' + missing.join(', ') : 'nosniff, frame DENY, Content-Security-Policy and Referrer-Policy present');

    // S4 input validation
    const badJson = await raw('POST', '/api/sales', '{not json', { 'Content-Type': 'application/json' });
    const big = await raw('POST', '/api/sales', 'x'.repeat(2 * 1024 * 1024), { 'Content-Type': 'application/json' }).catch(function (e) { return { status: 'connection error: ' + e.code }; });
    const unknown = await raw('POST', '/api/quote', JSON.stringify({ cart: [{ sku: "'; DROP TABLE sales;--", qty: 1 }] }), { 'Content-Type': 'application/json' });
    const s4 = badJson.status === 400 && big.status === 413 && unknown.status === 400;
    record('S4', 'Input validation', s4, 'invalid JSON -> ' + badJson.status + ', 2 MB request -> ' + big.status + ', injection-style item code -> ' + unknown.status + ' (expected 400, 413, 400)');

    // S5 path traversal
    const t1 = await raw('GET', '/../package.json');
    const t2 = await raw('GET', '/%2e%2e/%2e%2e/package.json');
    const leaked = [t1, t2].some(function (x) { return x.status === 200 && /"version"/.test(x.body); });
    record('S5', 'Path traversal blocked', !leaked, 'requests for files outside the web folder -> ' + t1.status + ', ' + t2.status);

    // S6 error handling
    const errs = [badJson, unknown, await raw('GET', '/api/sales/NOPE')];
    const leaks = errs.filter(function (x) { return /\bat .+\(|[A-Z]:\\|\/home\/|node:internal/.test(x.body); });
    record('S6', 'No internal details in errors', leaks.length === 0, leaks.length ? 'stack trace or path leaked' : 'error responses contain short messages only');

    // S7 data minimisation
    const m = JSON.parse((await raw('GET', '/api/members/lookup?phone=0123456789')).body);
    const extra = Object.keys(m).filter(function (k) { return ['found', 'name', 'tier', 'points'].indexOf(k) < 0; });
    record('S7', 'Member data minimisation (PDPA)', m.found && extra.length === 0 && m.name.split(' ').length === 1, 'lookup returns ' + Object.keys(m).join(', ') + ' (first name only, no phone or full name)');
  } catch (e) {
    record('S0', 'Runtime security checks', false, e.message);
  } finally {
    server.kill();
    [dataFile, dataFile + '.audit'].forEach(function (f) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } });
  }

  if (JUNIT) {
    const esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
    const fails = results.filter(function (r) { return !r.ok; }).length;
    const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<testsuites><testsuite name="Security scan" tests="' + results.length + '" failures="' + fails + '">']
      .concat(results.map(function (r) {
        const open = '<testcase classname="Security scan" name="' + esc(r.id + ' ' + r.name) + '"';
        return r.ok ? open + '><system-out>' + esc(r.note) + '</system-out></testcase>' : open + '><failure message="' + esc(r.note) + '"/></testcase>';
      })).concat(['</testsuite></testsuites>']).join('\n');
    fs.mkdirSync(path.dirname(path.resolve(JUNIT)), { recursive: true });
    fs.writeFileSync(JUNIT, xml);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### Security scan (OWASP Top 10, secrets, PDPA)', '', '| Result | Check | Detail |', '|---|---|---|']
      .concat(results.map(function (r) { return '| ' + (r.ok ? '✅ passed' : '❌ failed') + ' | ' + r.id + ' ' + r.name + ' | ' + r.note + ' |'; })).join('\n') + '\n\n');
  }
  const failed = results.filter(function (r) { return !r.ok; }).length;
  console.log(failed ? failed + ' security check(s) failed' : 'All ' + results.length + ' security checks passed');
  process.exit(failed ? 1 : 0);
})();
