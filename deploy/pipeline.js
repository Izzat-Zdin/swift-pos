#!/usr/bin/env node
'use strict';
/*
 SWIFT-POS deployment tool. Every command is one step of the report's procedure (Sections 3 and 4).
 GitHub Actions (.github/workflows/release.yml) calls these commands; you can also run them by hand.

 Build & CI (3.4, 3.5)
   commit-info                         show the commit being released
   syntax                              syntax check of all JavaScript
   test [--junit file]                 unit + integration tests
   package --out <dir>                 build the versioned release package
 Environments (3.2, 3.3, 3.6, 3.7)
   provision <env> --data sample|migrated   create the environment (IaC) and load data
   window-check <env>                  release window: quiet hours, no peak-season freeze
   deploy <env> --package <dir>        backup, deploy, health check + smoke test, auto-rollback
   acceptance <env> [--junit file]     UAT test cases T01-T03 + performance test
   migrate <env> [--mask] [--out dir]  data migration: export, clean, map, import, verify
 After go-live (3.8, 3.9, 4.2, 4.4, 4.5)
   monitor                             health checks and KPIs: stable release or roll back?
   rollback <env> [--reason text]      back to the last good version
   rollback-release                    roll back every environment running this release
   incident [--env e] [--reason text] [--out dir]   record the root cause (incident report)
   backup <env> | restore <env> [file] data backup and restore
 Housekeeping
   release [--approve]                 run the whole procedure locally (same order as GitHub Actions)
   status | history | start | stop | teardown --yes

 Environments: staging (port 4001), pilot (4002), production (4000).
 Runtime files live in SWIFTPOS_HOME (default: <user home>/SwiftPOS).
*/
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync, execSync } = require('child_process');
const readline = require('readline');
const migration = require('./migrate');

const ROOT = path.join(__dirname, '..');
const HOME = process.env.SWIFTPOS_HOME || path.join(os.homedir(), 'SwiftPOS');
const RELEASES = path.join(HOME, 'releases');
// Table 3.1 of the report: development, staging and production. Production is released
// to the pilot store first, then to all stores (Section 3.7).
const ENVS = ['development', 'staging', 'pilot', 'production'];
const LIVE = ['pilot', 'production'];
const IN_CI = /^true$/i.test(process.env.GITHUB_ACTIONS || '');

// ---------- output (plain text locally, annotations and job summaries in GitHub Actions) ----------
const tty = process.stdout.isTTY;
const col = function (code) { return function (s) { return tty ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s; }; };
const bold = col('1'), green = col('32'), red = col('31'), yellow = col('33'), cyan = col('36'), dim = col('2');
const oneLine = function (s) { return String(s).replace(/[\r\n]+/g, ' '); };
function heading(t) { console.log('\n' + cyan(bold(t))); }
function group(t) { console.log(IN_CI ? '::group::' + t : dim('  -- ' + t)); }
function endgroup() { if (IN_CI) console.log('::endgroup::'); }
function ok(m) { console.log('  ' + green('OK  ') + m); }
function info(m) { console.log('  ' + dim('..  ') + m); }
function warn(m) { console.log('  ' + yellow('!!  ') + m); if (IN_CI) console.log('::warning::' + oneLine(m)); }
function failMsg(m) { console.log('  ' + red('XX  ') + m); }
// Shows a markdown report on the GitHub Actions run summary page.
function summaryMd(text) {
  if (IN_CI && process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
}
function uploadSummary(file) { summaryMd(fs.readFileSync(file, 'utf8')); }
class PipelineError extends Error {}
function stop(m) { throw new PipelineError(m); }

// ---------- helpers ----------
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2)); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function opt(args, name, dflt) { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : dflt; }
function flag(args, name) { return args.indexOf(name) >= 0; }
function pkgVersion() { return readJson(path.join(ROOT, 'package.json'), {}).version; }
function git(cmd) { try { return execSync('git ' + cmd, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch (e) { return null; } }
function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return false; } }
function checkEnv(env) { if (ENVS.indexOf(env) < 0) stop('Environment must be one of: ' + ENVS.join(', ')); return env; }
function envDir(env) { return path.join(HOME, env); }
function dataFile(env) { return path.join(envDir(env), 'data', 'data.json'); }
function logFile(env) { return path.join(envDir(env), 'logs', 'server.log'); }
function config(env) {
  const c = readJson(path.join(ROOT, 'config', env + '.json'), null);
  if (!c || !c.port) stop('Missing or invalid configuration file config/' + env + '.json');
  return c;
}
function baseUrl(env) { return 'http://localhost:' + config(env).port; }
function state(env) { return readJson(path.join(envDir(env), 'state.json'), { current: null, previous: null, pid: null }); }
function setState(env, s) { writeJson(path.join(envDir(env), 'state.json'), s); }
function history(env, msg) {
  fs.mkdirSync(HOME, { recursive: true });
  const who = IN_CI ? 'GitHub Actions run #' + (process.env.GITHUB_RUN_NUMBER || '') : 'local';
  fs.appendFileSync(path.join(HOME, 'history.log'), new Date().toISOString() + '  ' + env.padEnd(10) + ' ' + msg + '  (' + who + ')\n');
}
function stamp() {
  const d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
async function getJson(url, opts) {
  const ctl = new AbortController();
  const t = setTimeout(function () { ctl.abort(); }, 3000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctl.signal }, opts || {}));
    const body = await r.json().catch(function () { return {}; });
    return { status: r.status, body: body };
  } finally { clearTimeout(t); }
}
async function health(env) {
  try { const h = await getJson(baseUrl(env) + '/health'); return h.status === 200 ? h.body : null; } catch (e) { return null; }
}
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  fs.readdirSync(src, { withFileTypes: true }).forEach(function (e) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  });
}
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(function (resolve) { rl.question(question, function (a) { rl.close(); resolve(a.trim().toLowerCase()); }); });
}

// ======================================================================
// Build & CI
// ======================================================================
function commitInfo() {
  heading('Commit: what is being released');
  const commit = git('rev-parse --short HEAD') || 'unknown';
  ok('Version ' + pkgVersion() + ' from commit ' + commit + ' on branch ' + (process.env.BUILD_SOURCEBRANCHNAME || git('rev-parse --abbrev-ref HEAD')));
  info('Message: ' + (git('log -1 --pretty=%s') || '-'));
  info('Author:  ' + (git('log -1 --pretty=%an') || '-'));
  info('Release notes: ' + (readJson(path.join(ROOT, 'package.json'), {}).releaseNotes || '-'));
}

function syntax() {
  heading('CI check 1: syntax check');
  const files = [];
  ['src', 'deploy', 'public', 'test'].forEach(function (d) {
    fs.readdirSync(path.join(ROOT, d)).filter(function (f) { return f.endsWith('.js'); }).forEach(function (f) { files.push(path.join(d, f)); });
  });
  files.forEach(function (f) {
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, f)], { encoding: 'utf8' });
    if (r.status !== 0) stop('Syntax error in ' + f + '\n' + r.stderr);
  });
  ok('All ' + files.length + ' JavaScript files compile');
}

function test(args) {
  heading('CI check 2: unit and integration tests');
  const junit = opt(args, '--junit');
  const nodeArgs = ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout'];
  if (junit) {
    fs.mkdirSync(path.dirname(path.resolve(junit)), { recursive: true });
    nodeArgs.push('--test-reporter=junit', '--test-reporter-destination=' + path.resolve(junit));
  }
  nodeArgs.push('test/*.test.js');
  const r = spawnSync(process.execPath, nodeArgs, { cwd: ROOT, stdio: 'inherit' });
  if (junit && fs.existsSync(junit)) {
    // List every test on the GitHub Actions run summary page.
    const xml = fs.readFileSync(junit, 'utf8');
    const cases = [];
    const re = /<testcase name="([^"]*)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g;
    let m;
    while ((m = re.exec(xml))) cases.push({ name: m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'), failed: /<failure/.test(m[3] || '') });
    const failed = cases.filter(function (c) { return c.failed; }).length;
    summaryMd(['### Unit and integration tests: ' + (cases.length - failed) + ' of ' + cases.length + ' passed', '', '| Result | Test |', '|---|---|']
      .concat(cases.map(function (c) { return '| ' + (c.failed ? '❌ failed' : '✅ passed') + ' | ' + c.name + ' |'; })).join('\n'));
  }
  if (r.status !== 0) stop('Automated tests failed. Nothing will be deployed.');
  ok('All automated tests passed' + (junit ? ' (results: ' + junit + ')' : ''));
}

function pack(args) {
  heading('Build the release package');
  const version = pkgVersion();
  const commit = git('rev-parse --short HEAD') || 'unknown';
  // Release gate: every release needs its own version number.
  const live = readJson(path.join(RELEASES, version, 'BUILD.json'), null);
  if (live && live.commit !== commit && ENVS.some(function (e) { const s = state(e); return s.current === version || s.previous === version; })) {
    stop('Version ' + version + ' is already deployed from commit ' + live.commit + '. Increase "version" in package.json (for example to the next minor version) and commit again.');
  }
  const out = path.resolve(opt(args, '--out', path.join(HOME, 'packages', version)));
  fs.rmSync(out, { recursive: true, force: true });
  copyDir(path.join(ROOT, 'src'), path.join(out, 'src'));
  copyDir(path.join(ROOT, 'public'), path.join(out, 'public'));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(out, 'package.json'));
  const build = {
    version: version, commit: commit, builtAt: new Date().toISOString(),
    run: process.env.GITHUB_RUN_NUMBER ? 'GitHub run #' + process.env.GITHUB_RUN_NUMBER : 'local', builtBy: IN_CI ? 'GitHub Actions' : os.userInfo().username
  };
  writeJson(path.join(out, 'BUILD.json'), build);
  ok('Release package v' + version + ' (commit ' + commit + ') built at ' + out);
  info('The same package is deployed to staging, the pilot store and production ("build once, deploy many")');
  return out;
}

// ======================================================================
// Releases on the server
// ======================================================================
function install(pkgDir) {
  const build = readJson(path.join(pkgDir, 'BUILD.json'), null);
  if (!build) stop('No BUILD.json in ' + pkgDir + '. Run "package" first.');
  const dir = path.join(RELEASES, build.version);
  const existing = readJson(path.join(dir, 'BUILD.json'), null);
  if (existing && existing.commit === build.commit) { info('Release v' + build.version + ' (commit ' + build.commit + ') already on the server'); return build.version; }
  if (existing) {
    const inUse = ENVS.some(function (e) { const s = state(e); return s.current === build.version || s.previous === build.version; });
    if (inUse) stop('Version ' + build.version + ' is already deployed from commit ' + existing.commit + '. Bump "version" in package.json for a new release.');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  copyDir(pkgDir, dir);
  ok('Release v' + build.version + ' (commit ' + build.commit + ') copied to the server');
  return build.version;
}

async function stopServer(env) {
  const s = state(env);
  if (alive(s.pid)) {
    try { process.kill(s.pid); } catch (e) { /* already gone */ }
    for (let i = 0; i < 30 && alive(s.pid); i++) await sleep(100);
  }
  s.pid = null; setState(env, s);
  for (let i = 0; i < 20; i++) { if (!(await health(env))) return; await sleep(150); }
  stop('Port ' + config(env).port + ' is still answering after stopping ' + env + '. Another program is using it; close it and try again.');
}

function startServer(env, version) {
  const dir = path.join(RELEASES, version);
  if (!fs.existsSync(path.join(dir, 'src', 'server.js'))) stop('Version ' + version + ' is not on the server');
  const conf = config(env);
  fs.mkdirSync(path.join(envDir(env), 'logs'), { recursive: true });
  // Configuration is deployed next to the environment, outside the code (Section 3.3).
  fs.copyFileSync(path.join(ROOT, 'config', env + '.json'), path.join(envDir(env), 'config.json'));
  const childEnv = Object.assign({}, process.env, {
    APP_ENV: env, PORT: String(conf.port),
    CONFIG_FILE: path.join(envDir(env), 'config.json'),
    DATA_FILE: dataFile(env),
    AUDIT_FILE: path.join(envDir(env), 'logs', 'audit.log')
  });
  // Keep the store server running after the CI job ends (the runner otherwise stops processes it started).
  Object.keys(childEnv).forEach(function (k) { if (/^(RUNNER_TRACKING_ID|VSTS_PROCESS_LOOKUP_ID)$/i.test(k)) delete childEnv[k]; });
  const out = fs.openSync(logFile(env), 'a');
  const child = spawn(process.execPath, [path.join(dir, 'src', 'server.js')], {
    cwd: dir, env: childEnv, detached: true, windowsHide: true, stdio: ['ignore', out, out]
  });
  child.unref();
  const s = state(env); s.pid = child.pid; setState(env, s);
  return child.pid;
}

// Health check + smoke test: a test sale is priced through the live API.
async function verify(env, version) {
  let h = null;
  for (let i = 0; i < 30 && !h; i++) { await sleep(300); h = await health(env); }
  if (!h) { failMsg('Health check failed: ' + baseUrl(env) + '/health did not answer'); return false; }
  if (h.version !== version) { failMsg('Health check failed: expected v' + version + ', found v' + h.version); return false; }
  ok('Health check passed: ' + env + ' runs v' + version + (h.checks ? ' (' + h.checks.products + ' products loaded)' : ''));
  try {
    const cat = await getJson(baseUrl(env) + '/api/catalog');
    const bags = cat.body.products.filter(function (p) { return p.category === 'Bags'; });
    const cart = bags.length >= 2 ? [{ sku: bags[0].sku, qty: 1 }, { sku: bags[1].sku, qty: 1 }] : [{ sku: cat.body.products[0].sku, qty: 1 }];
    const q = await getJson(baseUrl(env) + '/api/quote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cart: cart }) });
    if (q.status !== 200 || !(q.body.total > 0)) { failMsg('Smoke test failed: the test sale could not be priced'); return false; }
    ok('Smoke test passed: test sale priced at RM ' + q.body.total.toFixed(2) + (q.body.discount ? ' with promotion "' + q.body.lines[0].rule + '"' : ''));
  } catch (e) { failMsg('Smoke test failed: ' + e.message); return false; }
  return true;
}

function causeFromLog(env, offset) {
  const f = logFile(env);
  const fresh = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').slice(offset).split(/\r?\n/) : [];
  const errors = fresh.filter(function (l) { return /Error\b|Exception/.test(l) && !/^\s+at /.test(l); });
  return (errors.length ? errors.slice(0, 3) : fresh.filter(Boolean).slice(-3)).map(function (l) { return l.trim(); });
}

function backup(env, reason) {
  const f = dataFile(env);
  if (!fs.existsSync(f)) { info('No data to back up yet'); return null; }
  const dir = path.join(envDir(env), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const name = 'data-' + stamp() + (reason ? '-' + reason.replace(/[^a-z0-9.]+/gi, '-') : '') + '.json';
  fs.copyFileSync(f, path.join(dir, name));
  const all = fs.readdirSync(dir).filter(function (x) { return x.endsWith('.json'); }).sort();
  all.slice(0, Math.max(0, all.length - 10)).forEach(function (x) { fs.unlinkSync(path.join(dir, x)); });
  ok('Backup of ' + env + ' data taken: backups/' + name);
  return name;
}

async function deployTo(env, version) {
  const before = state(env);
  if (LIVE.indexOf(env) >= 0) backup(env, 'before-v' + version);
  info('Stopping ' + env + (before.current ? ' v' + before.current : '') + '. POS terminals keep selling offline and sync afterwards.');
  await stopServer(env);
  info('Starting ' + env + ' v' + version + ' on ' + baseUrl(env));
  const offset = fs.existsSync(logFile(env)) ? fs.statSync(logFile(env)).size : 0;
  startServer(env, version);
  if (await verify(env, version)) {
    const s = state(env);
    s.previous = before.current && before.current !== version ? before.current : before.previous;
    s.current = version;
    setState(env, s);
    history(env, 'DEPLOYED v' + version);
    return true;
  }
  const cause = causeFromLog(env, offset);
  warn('Cause from the ' + env + ' server log: ' + (cause.join(' | ') || 'no output'));
  writeJson(path.join(HOME, 'last-failure.json'), { at: new Date().toISOString(), env: env, version: version, stage: 'deploy', cause: cause });
  await stopServer(env);
  history(env, 'FAILED v' + version + ': ' + (cause[0] || 'health check failed'));
  if (before.current) {
    warn('AUTOMATIC ROLLBACK: restoring ' + env + ' to the last good version v' + before.current);
    startServer(env, before.current);
    if (await verify(env, before.current)) {
      const s = state(env); s.current = before.current; s.previous = before.previous; setState(env, s);
      history(env, 'AUTO-ROLLBACK to v' + before.current);
    }
  }
  return false;
}

async function deployCmd(env, args) {
  checkEnv(env);
  heading('Deploy to ' + env.toUpperCase());
  let version = opt(args, '--version');
  const pkgDir = opt(args, '--package');
  if (pkgDir) version = install(path.resolve(pkgDir));
  if (!version) version = pkgVersion();
  if (!(await deployTo(env, version))) stop('Deployment of v' + version + ' to ' + env + ' failed the health check' + (state(env).current ? ' and was rolled back automatically to v' + state(env).current : '') + '.');
  ok(env.toUpperCase() + ' is live on ' + baseUrl(env) + ' (v' + version + ')');
}

// ======================================================================
// Environment provisioning (infrastructure as code, Section 3.2)
// ======================================================================
async function provision(env, args) {
  checkEnv(env);
  const dataKind = opt(args, '--data', LIVE.indexOf(env) >= 0 ? 'migrated' : 'sample');
  heading('Provision ' + env.toUpperCase() + ' (infrastructure as code: same script for every environment)');
  const conf = config(env);

  group('1. Create the resources');
  const isNew = !fs.existsSync(path.join(envDir(env), 'environment.json'));
  ['data', 'logs', 'backups'].forEach(function (d) { fs.mkdirSync(path.join(envDir(env), d), { recursive: true }); });
  const manifest = readJson(path.join(envDir(env), 'environment.json'), { name: env, createdAt: new Date().toISOString() });
  manifest.port = conf.port; manifest.label = conf.label; manifest.updatedAt = new Date().toISOString();
  writeJson(path.join(envDir(env), 'environment.json'), manifest);
  ok((isNew ? 'Created' : 'Checked') + ' environment "' + env + '" at ' + envDir(env) + ' (port ' + conf.port + ')');
  endgroup();

  group('2. Configuration (kept outside the code)');
  ok('Settings from config/' + env + '.json, versioned in Git: label "' + conf.label + '", low-stock alert at ' + conf.lowStockThreshold);
  endgroup();

  group('3. Load the data');
  if (fs.existsSync(dataFile(env))) {
    const d = readJson(dataFile(env), {});
    ok('Data already loaded (' + (d.source || 'unknown') + '): ' + (d.products || []).length + ' products, ' + (d.members || []).length + ' members, ' + (d.sales || []).length + ' sales. Kept as is.');
  } else if (dataKind === 'sample') {
    writeJson(dataFile(env), require(path.join(ROOT, 'src', 'seed.js')).create());
    ok('Loaded sample data (no real customer data in ' + env + ')');
  } else {
    const r = migration.migrate(path.join(ROOT, 'migration', 'legacy-export'), path.join(ROOT, 'migration', 'field-map.json'));
    writeJson(dataFile(env), r.dataset);
    const check = migration.expectedTotals(readJson(dataFile(env), {}));
    const e = r.report.expected;
    if (check.products !== e.products || check.members !== e.members || check.memberPoints !== e.memberPoints || check.stockUnits !== e.stockUnits) stop('Imported data does not match the verified migration totals');
    ok('Go-live data import (migration step 6): ' + e.products + ' products, ' + e.members + ' members (' + e.memberPoints.toLocaleString() + ' points), ' + e.stockUnits + ' stock units. Totals verified.');
  }
  endgroup();

  group('4. Set access rights');
  const access = (readJson(path.join(ROOT, 'config', 'access.json'), {}) || {})[env] || {};
  writeJson(path.join(envDir(env), 'access.json'), access);
  ok('Users: ' + (access.users || []).join(', '));
  ok('Deploy approval: ' + (access.deployApproval || '-'));
  ok('Audit logging on: ' + path.join(envDir(env), 'logs', 'audit.log'));
  endgroup();

  group('5. Health check');
  const h = await health(env);
  if (h) ok('Service is running and healthy (v' + h.version + ')');
  else info('No service running yet. The deploy step starts it and runs the health check.');
  endgroup();
  if (isNew) history(env, 'PROVISIONED (' + dataKind + ' data)');
}

// ======================================================================
// Release window (Sections 3.1, 3.7, 4.1)
// ======================================================================
function windowCheck(env) {
  checkEnv(env);
  heading('Release window check for ' + env.toUpperCase());
  const cal = readJson(path.join(ROOT, 'config', 'release-calendar.json'), { freezes: [] });
  const now = new Date();
  const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  const freeze = cal.freezes.find(function (f) { return today >= f.start && today <= f.end; });
  if (freeze) {
    if (process.env.SWIFTPOS_EMERGENCY_CHANGE === 'approved') warn('Inside "' + freeze.name + '" but an emergency change was approved');
    else stop('Change freeze: "' + freeze.name + '" (' + freeze.start + ' to ' + freeze.end + '). No rollout during peak sales. Release after ' + freeze.end + '.');
  } else ok('No peak-season freeze today (' + today + ')');
  const next = cal.freezes.filter(function (f) { return f.start > today; }).sort(function (a, b) { return a.start < b.start ? -1 : 1; })[0];
  if (next) {
    const days = Math.ceil((new Date(next.start + 'T00:00:00') - now) / 86400000);
    info('Next freeze: ' + next.name + ' from ' + next.start + ' (in ' + days + ' days)');
  }
  const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const open = cal.storeOpeningHours || { open: '10:00', close: '22:00' };
  const storesOpen = hhmm >= open.open && hhmm < open.close;
  if (!storesOpen) ok('Quiet hours: stores are closed (' + hhmm + ')');
  else if (cal.enforceQuietHours) stop('Stores are open (' + open.open + '-' + open.close + '). Production releases run in quiet hours only.');
  else warn('Stores are open now (' + hhmm + '). Policy is to release after ' + open.close + '; allowed here for the demonstration (enforceQuietHours=false).');
}

// ======================================================================
// Acceptance tests (Section 3.5, Table 3.2)
// ======================================================================
function acceptance(env, args) {
  checkEnv(env);
  const a = [path.join(__dirname, 'acceptance.js'), baseUrl(env), '--suite', env.toUpperCase() + ' UAT'];
  const junit = opt(args, '--junit');
  if (junit) a.push('--junit', path.resolve(junit));
  const r = spawnSync(process.execPath, a, { stdio: 'inherit' });
  if (r.status !== 0) stop('User acceptance tests failed in ' + env + '. The release stops here.');
}

// ======================================================================
// Data migration (Section 3.6)
// ======================================================================
async function migrateCmd(env, args) {
  checkEnv(env);
  const masked = flag(args, '--mask');
  const out = path.resolve(opt(args, '--out', path.join(HOME, 'migration')));
  heading('Data migration from the legacy POS into ' + env.toUpperCase());
  const s = state(env);
  if (!s.current) stop(env + ' is not running yet. Deploy it first.');
  const r = migration.migrate(path.join(ROOT, 'migration', 'legacy-export'), path.join(ROOT, 'migration', 'field-map.json'));
  const rep = r.report;
  // Personal data never goes into pipeline logs or reports (PDPA): phone numbers are masked.
  const safeFix = function (t) {
    return /^members\.csv/.test(t) ? t.replace(/"[^"]*"/, '"(masked)"').replace(/\b0\d{8,10}\b/g, function (p) { return migration.maskPhone(p); }) : t;
  };

  group('Step 1. Export');
  ok(rep.steps[0].detail);
  endgroup();
  group('Step 2. Clean (' + rep.issues.length + ' problems fixed)');
  rep.issues.forEach(function (x) { info(safeFix(x.fix)); });
  ok(rep.issues.length + ' problems fixed');
  endgroup();
  group('Step 3. Map fields');
  const map = rep.steps[2].mapping;
  ['products', 'stock', 'members'].forEach(function (k) {
    info(k + ': ' + Object.keys(map[k]).map(function (f) { return f + ' -> ' + map[k][f]; }).join(', '));
  });
  info('branches: ' + Object.keys(map.branches).map(function (b) { return b + ' -> ' + map.branches[b]; }).join(', '));
  ok('Fields mapped with migration/field-map.json');
  endgroup();

  group('Step 4. Import to ' + env + (masked ? ' (personal data masked, PDPA)' : ''));
  backup(env, 'before-migration');
  await stopServer(env);
  writeJson(dataFile(env), masked ? migration.mask(r.dataset) : r.dataset);
  startServer(env, s.current);
  if (!(await verify(env, s.current))) stop(env + ' did not come back after the import');
  ok('Imported into ' + env + (masked ? '; member names replaced with test names' : ''));
  endgroup();

  group('Step 5. Verify');
  const e = rep.expected;
  const m = (await getJson(baseUrl(env) + '/api/metrics')).body.counts;
  const st = (await getJson(baseUrl(env) + '/api/stock')).body;
  const byOutlet = {};
  st.rows.forEach(function (row) { Object.keys(row.byOutlet).forEach(function (o) { byOutlet[o] = (byOutlet[o] || 0) + row.byOutlet[o]; }); });
  const checks = [
    ['Products', e.products, m.products],
    ['Members', e.members, m.members],
    ['Member points', e.memberPoints, m.memberPoints],
    ['Stock units (all outlets)', e.stockUnits, m.stockUnits]
  ].concat(Object.keys(e.stockByOutlet).map(function (o) { return ['Stock units at ' + o, e.stockByOutlet[o], byOutlet[o] || 0]; }));
  let bad = 0;
  checks.forEach(function (c) {
    const same = c[1] === c[2];
    if (!same) bad++;
    (same ? ok : failMsg)(c[0].padEnd(26) + ' legacy (cleaned) ' + String(c[1]).padStart(6) + '   ' + env + ' ' + String(c[2]).padStart(6) + (same ? '   match' : '   MISMATCH'));
  });
  endgroup();
  if (bad) stop(bad + ' totals do not match. Do not go live; investigate the migration.');

  group('Step 6. Import to production');
  info('Done at go-live by the Pilot and Production stages, in quiet hours, with the same verified totals');
  endgroup();

  fs.mkdirSync(out, { recursive: true });
  const md = ['# Data migration report (Section 3.6)', '',
    '**Target:** ' + env + (masked ? ' (personal data masked)' : '') + ' · **Run:** ' + (process.env.GITHUB_RUN_NUMBER ? 'GitHub run #' + process.env.GITHUB_RUN_NUMBER : 'local') + ' · **Date:** ' + new Date().toLocaleString(), '',
    '| Step | Result |', '|---|---|',
    '| 1. Export | ' + rep.steps[0].detail + ' |',
    '| 2. Clean | ' + rep.issues.length + ' problems fixed |',
    '| 3. Map fields | migration/field-map.json |',
    '| 4. Import to ' + env + ' | Done' + (masked ? ', names masked' : '') + ' |',
    '| 5. Verify | ' + (checks.length - bad) + ' of ' + checks.length + ' totals match |',
    '| 6. Import to production | At go-live (Pilot and Production stages) |', '',
    '## Verification', '', '| Check | Legacy (cleaned) | ' + env + ' | Result |', '|---|---:|---:|---|']
    .concat(checks.map(function (c) { return '| ' + c[0] + ' | ' + c[1] + ' | ' + c[2] + ' | ' + (c[1] === c[2] ? 'Match' : '**Mismatch**') + ' |'; }))
    .concat(['', '## Problems fixed while cleaning', ''])
    .concat(rep.issues.map(function (x) { return '- ' + safeFix(x.fix); }));
  fs.writeFileSync(path.join(out, 'migration-report.md'), md.join('\n'));
  uploadSummary(path.join(out, 'migration-report.md'));
  history(env, 'MIGRATED legacy data (' + e.products + ' products, ' + e.members + ' members, ' + e.stockUnits + ' stock units)');
  ok('All totals match. Migration verified. Report: ' + path.join(out, 'migration-report.md'));
}

// ======================================================================
// Monitoring (Sections 3.8, 4.4)
// ======================================================================
async function monitor(args) {
  heading('Monitor health & KPIs');
  const slo = readJson(path.join(ROOT, 'config', 'slo.json'), {});
  const release = opt(args, '--release', pkgVersion());
  const rows = [];
  let critical = [];
  for (const env of ENVS) {
    const s = state(env);
    if (!s.current) { info(env + ': not deployed yet'); continue; }
    group(env.toUpperCase());
    const h1 = await health(env);
    await sleep(1500);
    const h2 = await health(env);
    let met = null;
    try { met = (await getJson(baseUrl(env) + '/api/metrics')).body; } catch (e) { met = null; }
    const notes = [];
    let status = 'Healthy';
    if (!h1 || !h2) { status = 'DOWN'; critical.push(env + ' is not answering its health check'); }
    else if (LIVE.indexOf(env) >= 0 && h2.version !== release) { status = 'Wrong version'; critical.push(env + ' runs v' + h2.version + ', expected v' + release); }
    if (met) {
      const k = met.kpi;
      if (k.serverErrorRatePercent >= (slo.criticalServerErrorRatePercent || 5)) { status = 'Errors'; critical.push(env + ' server error rate ' + k.serverErrorRatePercent + '%'); }
      else if (k.serverErrorRatePercent >= (slo.warnServerErrorRatePercent || 1)) notes.push('error rate ' + k.serverErrorRatePercent + '%');
      if (k.avgSaleSeconds && k.avgSaleSeconds > (slo.maxAvgSaleSeconds || 120)) notes.push('slow checkout (' + k.avgSaleSeconds + ' s per sale)');
      if (k.maxSyncDelaySeconds && k.maxSyncDelaySeconds > (slo.rpoMinutes || 15) * 60) notes.push('an offline sale took ' + Math.round(k.maxSyncDelaySeconds / 60) + ' min to sync (over the ' + slo.rpoMinutes + '-min RPO)');
      if (met.counts.negativeStockLines) notes.push(met.counts.negativeStockLines + ' negative stock line(s): check for oversell');
    }
    const row = {
      env: env, version: h2 ? h2.version : (s.current + '?'), status: status,
      uptime: met ? met.kpi.uptimeSec + ' s' : '-',
      sale: met && met.kpi.avgSaleSeconds != null ? met.kpi.avgSaleSeconds + ' s' : 'no sales yet',
      sync: met && met.kpi.avgSyncDelaySeconds != null ? met.kpi.avgSyncDelaySeconds + ' s' : 'no offline sales',
      errors: met ? met.kpi.serverErrorRatePercent + ' %' : '-',
      notes: notes.join('; ') || '-'
    };
    rows.push(row);
    (status === 'Healthy' ? ok : failMsg)(env + ' v' + row.version + ': ' + status + ' · uptime ' + row.uptime + ' · avg time per sale ' + row.sale + ' · avg sync delay ' + row.sync + ' · server errors ' + row.errors);
    notes.forEach(function (n) { warn(env + ': ' + n); });
    endgroup();
  }
  info('Support calls per store: ' + (slo.supportCallsNote || 'tracked by the support desk'));
  const stable = critical.length === 0;
  const md = ['# Release health report (Sections 3.8 and 4.4)', '',
    '**Release:** v' + release + ' · **Checked:** ' + new Date().toLocaleString(), '',
    '| Environment | Version | Health | Uptime | Avg time per sale | Avg sync delay after outage | Server errors | Notes |',
    '|---|---|---|---|---|---|---|---|']
    .concat(rows.map(function (r) { return '| ' + r.env + ' | v' + r.version + ' | ' + r.status + ' | ' + r.uptime + ' | ' + r.sale + ' | ' + r.sync + ' | ' + r.errors + ' | ' + r.notes + ' |'; }))
    .concat(['', stable ? '**Decision: STABLE RELEASE.** All health checks passed; no rollback needed.' :
      '**Decision: CRITICAL ISSUE, ROLL BACK.** ' + critical.join('; ') + '. The release lead approves the rollback stage.',
    '', 'Service levels: RPO ' + slo.rpoMinutes + ' min, RTO ' + slo.rtoMinutes + ' min, support calls tracked by the helpdesk.']);
  const out = path.join(HOME, 'reports');
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, 'health-' + stamp() + '.md');
  fs.writeFileSync(file, md.join('\n'));
  uploadSummary(file);
  if (!stable) {
    writeJson(path.join(HOME, 'last-failure.json'), { at: new Date().toISOString(), env: 'monitor', version: release, stage: 'monitor', cause: critical });
    stop('Critical issue after release: ' + critical.join('; '));
  }
  ok('STABLE RELEASE: v' + release + ' is healthy in every environment');
}

// ======================================================================
// Rollback and incidents (Sections 3.9, 4.2)
// ======================================================================
async function rollback(env, args) {
  checkEnv(env);
  const reason = opt(args, '--reason', 'Release lead decision');
  heading('Rollback ' + env.toUpperCase());
  const s = state(env);
  if (!s.previous) stop('There is no previous version of ' + env + ' to roll back to.');
  const from = s.current, to = s.previous;
  const h = await health(env);
  info('1. Detect: ' + env + ' runs v' + from + (h ? ' (health: ok)' : ' (health: NOT answering)') + '. Reported problem: ' + reason);
  info('2. Decide: ' + (IN_CI ? 'the release lead approved this rollback in GitHub (production environment approval)' : 'release lead decision'));
  let salesBefore = null;
  try { salesBefore = (await getJson(baseUrl(env) + '/api/metrics')).body.counts.sales; } catch (e) { /* server may be down */ }
  backup(env, 'before-rollback-from-v' + from);
  await stopServer(env);
  info('3. Roll back: starting the last good version v' + to);
  info('4. Keep selling: POS terminals queue sales offline during the switch and sync automatically');
  startServer(env, to);
  if (!(await verify(env, to))) stop('Rollback target v' + to + ' is unhealthy. Escalate to the engineering team.');
  const n = state(env); n.current = to; n.previous = from; setState(env, n);
  if (salesBefore != null) {
    const after = (await getJson(baseUrl(env) + '/api/metrics')).body.counts.sales;
    ok('5. Verify: ' + env + ' is back on v' + to + '; sales records kept (' + after + ' before and after: ' + (after === salesBefore ? 'same' : 'CHANGED') + ')');
  } else ok('5. Verify: ' + env + ' is back on v' + to);
  history(env, 'ROLLBACK from v' + from + ' to v' + to + ': ' + reason);
  writeJson(path.join(HOME, 'last-failure.json'), { at: new Date().toISOString(), env: env, version: from, stage: 'rollback', cause: [reason], rolledBackTo: to });
  info('6. Fix and record: run the "incident" step, fix v' + from + ' in development, re-test in staging');
}

async function rollbackRelease(args) {
  const release = opt(args, '--release', pkgVersion());
  heading('Roll back release v' + release + ' (pilot store and production)');
  let done = 0;
  for (const env of ['production', 'pilot']) {
    if (state(env).current === release) { await rollback(env, ['--reason', 'Release v' + release + ' failed the post-release health check']); done++; }
  }
  if (!done) info('No environment is running v' + release + ' (already rolled back automatically).');
}

async function incident(args) {
  const env = opt(args, '--env');
  const reason = opt(args, '--reason');
  const out = path.resolve(opt(args, '--out', path.join(HOME, 'incidents')));
  heading('Log root cause (incident record)');
  const last = readJson(path.join(HOME, 'last-failure.json'), null);
  const fresh = last && (Date.now() - Date.parse(last.at)) < 6 * 3600000 ? last : null;
  const hist = fs.existsSync(path.join(HOME, 'history.log')) ? fs.readFileSync(path.join(HOME, 'history.log'), 'utf8').trim().split(/\r?\n/).slice(-8) : [];
  const status = ENVS.map(function (e) { const s = state(e); return '| ' + e + ' | v' + (s.current || '-') + ' | v' + (s.previous || '-') + ' |'; });
  let what = 'Deployment problem';
  if (fresh && fresh.stage === 'deploy') what = 'Release v' + fresh.version + ' failed its health check in ' + fresh.env + ' and was rolled back automatically';
  else if (fresh && fresh.stage === 'monitor') what = 'Release v' + fresh.version + ' failed the post-release health check';
  else if (fresh && fresh.stage === 'rollback' && fresh.rolledBackTo) what = 'Problem reported in ' + fresh.env + ' on v' + fresh.version + '; rolled back to v' + fresh.rolledBackTo;
  else if (fresh) what = 'Pipeline step "' + fresh.stage + '" failed' + (fresh.env ? ' (' + fresh.env + ')' : '');
  if (reason && !(fresh && fresh.stage === 'rollback' && fresh.rolledBackTo)) what = reason + (fresh ? ' (' + what + ')' : '');
  const title = 'Incident: ' + what + (fresh && fresh.cause && fresh.cause[0] ? ' (' + String(fresh.cause[0]).slice(0, 80) + ')' : '');
  const md = ['# ' + title, '',
    '**When:** ' + new Date().toLocaleString() + ' · **Run:** ' + (opt(args, '--run') || (process.env.GITHUB_RUN_NUMBER ? 'GitHub run #' + process.env.GITHUB_RUN_NUMBER : 'local')) + (opt(args, '--url') ? ' · [Pipeline run](' + opt(args, '--url') + ')' : ''), '',
    '## What happened', '', '- ' + what].concat(fresh ? ['- Environment: ' + fresh.env, '- Version: v' + fresh.version] : [])
    .concat(['', '## Root cause (from the logs)', ''])
    .concat(fresh && fresh.cause && fresh.cause.length ? fresh.cause.map(function (c) { return '    ' + c; }) : ['    Not captured automatically. Describe it here.'])
    .concat(['', '## Current state', '', '| Environment | Running | Previous |', '|---|---|---|']).concat(status)
    .concat(['', '## Timeline', ''].concat(hist.map(function (h) { return '    ' + h; })))
    .concat(['', '## Actions', '', '1. Stores kept selling (offline mode during any switch).',
      '2. Affected environment returned to the last good version (automatic or by the release lead).',
      '3. Fix in development, add a test that catches this problem, re-test in staging, then release again.',
      '4. Inform the client and record the lesson (this record).']);
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, 'incident-' + stamp() + '.md');
  fs.writeFileSync(file, md.join('\n'));
  fs.appendFileSync(path.join(HOME, 'incidents.log'), new Date().toISOString() + '  ' + title + '\n');
  uploadSummary(file);
  ok('Incident recorded: ' + title);
  if (flag(args, '--github-issue')) await githubIssue(title.slice(0, 250), fs.readFileSync(file, 'utf8'));
  info('File: ' + file);
}

// Logs the root cause as a GitHub issue (Figure 3.1: "log root cause"), using the run's own token.
async function githubIssue(title, body) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) { warn('No GITHUB_TOKEN/GITHUB_REPOSITORY: GitHub issue not created'); return; }
  try {
    const r = await fetch((process.env.GITHUB_API_URL || 'https://api.github.com') + '/repos/' + repo + '/issues', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'swift-pos-pipeline' },
      body: JSON.stringify({ title: title, body: body, labels: ['incident'] })
    });
    const j = await r.json().catch(function () { return {}; });
    if (r.status === 201) { ok('Root cause logged as GitHub issue #' + j.number + ': ' + j.html_url); summaryMd('**Incident logged:** [issue #' + j.number + '](' + j.html_url + ')'); }
    else warn('Could not create the GitHub issue (HTTP ' + r.status + ')');
  } catch (e) { warn('Could not create the GitHub issue: ' + e.message); }
}

async function restore(env, args) {
  checkEnv(env);
  heading('Restore ' + env.toUpperCase() + ' data from backup (Section 4.5)');
  const dir = path.join(envDir(env), 'backups');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(function (x) { return x.endsWith('.json'); }).sort() : [];
  const name = args[0] && !args[0].startsWith('--') ? args[0] : files[files.length - 1];
  if (!name) stop('No backups for ' + env);
  const s = state(env);
  const t0 = Date.now();
  backup(env, 'before-restore');
  await stopServer(env);
  fs.copyFileSync(path.join(dir, name), dataFile(env));
  startServer(env, s.current);
  if (!(await verify(env, s.current))) stop('Service did not start after the restore');
  ok('Restored ' + name + ' in ' + Math.round((Date.now() - t0) / 1000) + ' s (RTO target: 1 hour)');
  history(env, 'RESTORED data from ' + name);
}

// ======================================================================
// Status and housekeeping
// ======================================================================
async function status() {
  heading('SWIFT-POS environments (' + HOME + ')');
  for (const env of ENVS) {
    const s = state(env);
    const h = await health(env);
    const live = h ? green('healthy, v' + h.version) : red('not running');
    console.log('  ' + env.toUpperCase().padEnd(11) + ' ' + baseUrl(env).padEnd(23) + ' current: v' + (s.current || '-').padEnd(7) + ' previous: v' + (s.previous || '-').padEnd(7) + ' ' + live);
  }
  console.log('  Repository version (package.json): v' + pkgVersion());
}
function showHistory() {
  const f = path.join(HOME, 'history.log');
  console.log(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 'No deployments yet.');
}
async function startAll() {
  for (const env of ENVS) {
    const s = state(env);
    if (!s.current) { info(env + ' has no deployed version yet'); continue; }
    await stopServer(env);
    startServer(env, s.current);
    await verify(env, s.current);
  }
}
async function stopAll() { for (const env of ENVS) { await stopServer(env); ok(env + ' stopped'); } }
async function teardown(args) {
  if (!flag(args, '--yes')) stop('This deletes every environment, its data and backups in ' + HOME + '. Re-run with --yes.');
  await stopAll();
  fs.rmSync(HOME, { recursive: true, force: true });
  ok('Removed ' + HOME + '. The next pipeline run provisions everything from scratch.');
}

// The whole procedure locally, in the same order as azure-pipelines.yml.
async function release(args) {
  const approve = flag(args, '--approve');
  const version = pkgVersion();
  const T = 6;
  console.log(bold('\nSWIFT-POS release v' + version + ' (local run of the GitHub Actions workflow)'));
  const gate = async function (question) {
    if (approve) { ok('Approved (--approve): ' + question); return; }
    if (!process.stdin.isTTY) stop('Approval needed: ' + question + ' Re-run with --approve.');
    if ((await ask('  ' + question + ' (y/n) ')) !== 'y') stop('Not approved. Stopped before going further.');
    ok('Approved');
  };
  heading('[1/' + T + '] Commit'); commitInfo();
  if (git('status --porcelain')) stop('There are uncommitted changes. Only committed code can be released.');
  heading('[2/' + T + '] Build & CI checks'); syntax(); test([]);
  const sec = spawnSync(process.execPath, [path.join(__dirname, 'security-scan.js')], { stdio: 'inherit' });
  if (sec.status !== 0) stop('Security scan failed. Nothing will be deployed.');
  const pkgDir = pack([]);
  heading('[3/' + T + '] Staging + UAT');
  install(pkgDir);
  await provision('development', ['--data', 'sample']);
  if (!(await deployTo('development', version))) stop('Development deployment failed. Nothing else was touched.');
  await provision('staging', ['--data', 'sample']);
  if (!(await deployTo('staging', version))) stop('Staging deployment failed. Production was not touched.');
  acceptance('staging', []);
  heading('[4/' + T + '] Migrate & verify data');
  await migrateCmd('staging', ['--mask']);
  heading('[5/' + T + '] Release: pilot store first, then all stores');
  await gate('UAT sign-off (Operations, Finance, Legal): release v' + version + ' to the PILOT store?');
  windowCheck('pilot');
  await provision('pilot', ['--data', 'migrated']);
  if (!(await deployTo('pilot', version))) stop('Pilot deployment failed and was rolled back.');
  await gate('Pilot store review passed: roll v' + version + ' out to ALL stores?');
  windowCheck('production');
  await provision('production', ['--data', 'migrated']);
  if (!(await deployTo('production', version))) { await rollbackRelease(['--release', version]); stop('Production deployment failed; release rolled back.'); }
  heading('[6/' + T + '] Monitor health & KPIs');
  try { await monitor(['--release', version]); }
  catch (e) {
    if (!(e instanceof PipelineError)) throw e;
    failMsg(e.message);
    await gate('Release lead: roll back v' + version + '?');
    await rollbackRelease(['--release', version]);
    await incident([]);
    stop('Release v' + version + ' was rolled back.');
  }
  console.log('\n' + green(bold('Release v' + version + ' completed: staging, pilot store and production are healthy.')) + '\n');
}

// ======================================================================
async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0], a = argv[1], rest = argv.slice(1), rest2 = argv.slice(2);
  try {
    if (cmd === 'commit-info') commitInfo();
    else if (cmd === 'syntax') syntax();
    else if (cmd === 'test') test(rest);
    else if (cmd === 'package') pack(rest);
    else if (cmd === 'provision') await provision(a, rest2);
    else if (cmd === 'window-check') windowCheck(a);
    else if (cmd === 'deploy') await deployCmd(a, rest2);
    else if (cmd === 'acceptance') acceptance(a, rest2);
    else if (cmd === 'migrate') await migrateCmd(a, rest2);
    else if (cmd === 'monitor') await monitor(rest);
    else if (cmd === 'rollback') await rollback(a || 'production', rest2);
    else if (cmd === 'rollback-release') await rollbackRelease(rest);
    else if (cmd === 'incident') await incident(rest);
    else if (cmd === 'backup') { checkEnv(a); backup(a, 'manual'); }
    else if (cmd === 'restore') await restore(a, rest2);
    else if (cmd === 'release') await release(rest);
    else if (cmd === 'status') await status();
    else if (cmd === 'history') showHistory();
    else if (cmd === 'start') await startAll();
    else if (cmd === 'stop') await stopAll();
    else if (cmd === 'teardown') await teardown(rest);
    else { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].split('/*')[1]); process.exit(1); }
  } catch (e) {
    if (e instanceof PipelineError) {
      console.log('\n' + red(bold('STOPPED: ')) + e.message + '\n');
      // Remember the failure for the "Log root cause" step, unless a more specific record was just written.
      const last = readJson(path.join(HOME, 'last-failure.json'), null);
      if (!last || Date.now() - Date.parse(last.at) > 5000) {
        try { writeJson(path.join(HOME, 'last-failure.json'), { at: new Date().toISOString(), env: ENVS.indexOf(a) >= 0 ? a : null, version: pkgVersion(), stage: cmd, cause: [e.message] }); } catch (x) { /* ignore */ }
      }
      if (IN_CI) console.log('::error::' + oneLine(e.message));
      process.exit(1);
    }
    throw e;
  }
}
main();
