#!/usr/bin/env node
'use strict';
/*
 SWIFT-POS deployment pipeline (Section 3 of the report, executed for real).

   node deploy/pipeline.js release [--approve]   full pipeline: commit -> build -> tests -> staging -> approval -> production
   node deploy/pipeline.js deploy <env> [ver]    deploy an already-built version to one environment
   node deploy/pipeline.js rollback <env>        go back to the previous good version
   node deploy/pipeline.js status                show what runs where
   node deploy/pipeline.js history               show the release log
   node deploy/pipeline.js start | stop          start or stop both environments

 Runtime files live in .deploy/ (releases, per-environment database, logs, state).
*/
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execSync } = require('child_process');
const readline = require('readline');

const ROOT = path.join(__dirname, '..');
const RUNTIME = path.join(ROOT, '.deploy');
const RELEASES = path.join(RUNTIME, 'releases');
const ENVS = ['staging', 'production'];

// ---------- output ----------
const tty = process.stdout.isTTY;
const col = function (code) { return function (s) { return tty ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s; }; };
const bold = col('1'), green = col('32'), red = col('31'), yellow = col('33'), cyan = col('36'), dim = col('2');
function stage(n, total, title) { console.log('\n' + cyan('[' + n + '/' + total + ']') + ' ' + bold(title)); }
function ok(msg) { console.log('  ' + green('OK  ') + msg); }
function info(msg) { console.log('  ' + dim('..  ') + msg); }
function warn(msg) { console.log('  ' + yellow('!!  ') + msg); }
function failMsg(msg) { console.log('  ' + red('XX  ') + msg); }
class PipelineError extends Error {}
function stop(msg) { throw new PipelineError(msg); }

// ---------- helpers ----------
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2)); }
function envDir(env) { return path.join(RUNTIME, env); }
function config(env) {
  const f = path.join(ROOT, 'config', env + '.json');
  const c = readJson(f, null);
  if (!c || !c.port) stop('Missing or invalid configuration file config/' + env + '.json');
  return c;
}
function state(env) { return readJson(path.join(envDir(env), 'state.json'), { current: null, previous: null, pid: null }); }
function setState(env, s) { writeJson(path.join(envDir(env), 'state.json'), s); }
function history(env, msg) {
  fs.mkdirSync(envDir(env), { recursive: true });
  fs.appendFileSync(path.join(RUNTIME, 'history.log'), new Date().toISOString() + '  ' + env.padEnd(10) + ' ' + msg + '\n');
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function pkgVersion() { return readJson(path.join(ROOT, 'package.json'), {}).version; }
function git(cmd) {
  try { return execSync('git ' + cmd, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch (e) { return null; }
}
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}
async function getJson(url, opts) {
  const ctl = new AbortController();
  const t = setTimeout(function () { ctl.abort(); }, 2000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctl.signal }, opts || {}));
    const body = await r.json().catch(function () { return {}; });
    return { status: r.status, body: body };
  } finally { clearTimeout(t); }
}

// ---------- build ----------
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  fs.readdirSync(src, { withFileTypes: true }).forEach(function (e) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  });
}
function build(version, commit) {
  const dir = path.join(RELEASES, version);
  const existing = readJson(path.join(dir, 'BUILD.json'), null);
  if (existing) {
    if (existing.commit === commit) { info('Version ' + version + ' already built from ' + commit + ', reusing it'); return dir; }
    const inUse = ENVS.some(function (e) { const s = state(e); return s.current === version || s.previous === version; });
    if (inUse) stop('Version ' + version + ' is already deployed from a different commit. Bump "version" in package.json first.');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  copyDir(path.join(ROOT, 'src'), path.join(dir, 'src'));
  copyDir(path.join(ROOT, 'public'), path.join(dir, 'public'));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  writeJson(path.join(dir, 'BUILD.json'), { version: version, commit: commit, builtAt: new Date().toISOString() });
  return dir;
}

// ---------- run / stop servers ----------
async function stopServer(env) {
  const s = state(env);
  if (alive(s.pid)) {
    try { process.kill(s.pid); } catch (e) { /* already gone */ }
    for (let i = 0; i < 20 && alive(s.pid); i++) await sleep(100);
  }
  s.pid = null; setState(env, s);
}
function startServer(env, version) {
  const dir = path.join(RELEASES, version);
  if (!fs.existsSync(path.join(dir, 'src', 'server.js'))) stop('Version ' + version + ' has not been built');
  const conf = config(env);
  fs.mkdirSync(envDir(env), { recursive: true });
  const log = fs.openSync(path.join(envDir(env), 'server.log'), 'a');
  const child = spawn(process.execPath, [path.join(dir, 'src', 'server.js')], {
    cwd: dir,
    env: Object.assign({}, process.env, {
      APP_ENV: env,
      PORT: String(conf.port),
      CONFIG_FILE: path.join(ROOT, 'config', env + '.json'),   // configuration kept outside the release
      DATA_FILE: path.join(envDir(env), 'data.json')          // data survives every deployment and rollback
    }),
    detached: true, windowsHide: true, stdio: ['ignore', log, log]
  });
  child.unref();
  const s = state(env); s.pid = child.pid; setState(env, s);
  return child.pid;
}

// Health check + smoke test (a test sale is priced through the live API).
async function verify(env, version) {
  const base = 'http://localhost:' + config(env).port;
  let h = null;
  for (let i = 0; i < 25; i++) {
    await sleep(300);
    try { h = await getJson(base + '/health'); if (h.status === 200) break; } catch (e) { h = null; }
  }
  if (!h || h.status !== 200) { failMsg('Health check failed: ' + base + '/health did not answer'); return false; }
  if (h.body.version !== version) { failMsg('Health check failed: expected v' + version + ', got v' + h.body.version); return false; }
  ok('Health check passed: ' + env + ' is running v' + version);
  try {
    const q = await getJson(base + '/api/quote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cart: [{ sku: 'BG-TOTE-TAN', qty: 2 }] }) });
    if (q.status !== 200 || !(q.body.total > 0)) { failMsg('Smoke test failed: test sale could not be priced'); return false; }
    ok('Smoke test passed: test sale of 2 totes priced at RM ' + q.body.total.toFixed(2) + ' (' + (q.body.lines[0].rule || 'no promotion') + ')');
  } catch (e) { failMsg('Smoke test failed: ' + e.message); return false; }
  return true;
}

// Deploy one version to one environment; roll back automatically if it is unhealthy.
async function deployTo(env, version) {
  const before = state(env);
  info('Stopping ' + env + (before.current ? ' v' + before.current : '') + ' (POS terminals keep selling offline)');
  await stopServer(env);
  info('Starting ' + env + ' v' + version + ' on port ' + config(env).port);
  const logFile = path.join(envDir(env), 'server.log');
  const logStart = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
  startServer(env, version);
  if (await verify(env, version)) {
    const s = state(env);
    s.previous = before.current && before.current !== version ? before.current : before.previous;
    s.current = version;
    setState(env, s);
    history(env, 'DEPLOYED v' + version);
    return true;
  }
  // Show the cause from this start-up only (the error line, not the whole stack trace).
  const fresh = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(logStart).split(/\r?\n/) : [];
  const errors = fresh.filter(function (l) { return /Error\b|Exception/.test(l) && !/^\s+at /.test(l); });
  warn('Cause from ' + env + ' server log (.deploy/' + env + '/server.log):');
  (errors.length ? errors.slice(0, 3) : fresh.filter(Boolean).slice(-3)).forEach(function (l) { console.log('      ' + red(l.trim())); });
  await stopServer(env);
  history(env, 'FAILED v' + version);
  if (before.current) {
    warn('AUTOMATIC ROLLBACK: restoring ' + env + ' to last good version v' + before.current);
    startServer(env, before.current);
    if (await verify(env, before.current)) {
      const s = state(env); s.current = before.current; s.previous = before.previous; setState(env, s);
      history(env, 'AUTO-ROLLBACK to v' + before.current);
    }
  }
  return false;
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(function (resolve) { rl.question(question, function (a) { rl.close(); resolve(a.trim().toLowerCase()); }); });
}

// ---------- commands ----------
async function release(args) {
  const T = 6;
  const version = pkgVersion();
  console.log(bold('\nSWIFT-POS release pipeline · v' + version));

  stage(1, T, 'Source control');
  const commit = git('rev-parse --short HEAD');
  if (!commit) stop('This folder is not a Git repository with at least one commit.');
  const dirty = git('status --porcelain');
  if (dirty) stop('There are uncommitted changes. Only committed code can be released:\n' + dirty.split('\n').map(function (l) { return '      ' + l; }).join('\n'));
  ok('Commit ' + commit + ' on branch ' + git('rev-parse --abbrev-ref HEAD') + ': "' + git('log -1 --pretty=%s') + '"');

  stage(2, T, 'Build release package');
  build(version, commit);
  ok('Built .deploy/releases/' + version + ' (code + web app + BUILD.json)');

  stage(3, T, 'Automated checks');
  const files = fs.readdirSync(path.join(ROOT, 'src')).filter(function (f) { return f.endsWith('.js'); });
  files.forEach(function (f) {
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, 'src', f)], { encoding: 'utf8' });
    if (r.status !== 0) stop('Syntax check failed in src/' + f + '\n' + r.stderr);
  });
  ok('Syntax check passed (' + files.length + ' files)');
  const t = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'test/*.test.js'], { cwd: ROOT, encoding: 'utf8' });
  const out = (t.stdout || '') + (t.stderr || '');
  out.split('\n').filter(function (l) { return /✔|✖|ℹ (tests|pass|fail)/.test(l); }).forEach(function (l) { console.log('      ' + l.trim()); });
  if (t.status !== 0) stop('Automated tests failed. Nothing was deployed.');
  ok('All automated tests passed');

  stage(4, T, 'Deploy to STAGING');
  if (!(await deployTo('staging', version))) stop('Staging deployment failed. Production was not touched.');
  ok('Staging is live: http://localhost:' + config('staging').port);

  stage(5, T, 'Review and approval (user acceptance in staging)');
  let approved = args.indexOf('--approve') >= 0;
  if (approved) ok('Approved on the command line (--approve)');
  else if (process.stdin.isTTY) {
    info('Test the new version in staging now: http://localhost:' + config('staging').port);
    approved = (await ask('  Release lead: approve v' + version + ' for PRODUCTION? (y/n) ')) === 'y';
  } else stop('Approval needed. Re-run with --approve after testing staging.');
  if (!approved) { history('staging', 'v' + version + ' NOT approved for production'); stop('Release not approved. Production stays on v' + (state('production').current || 'none') + '.'); }
  ok('Release approved');

  stage(6, T, 'Release to PRODUCTION (quiet hours)');
  if (!(await deployTo('production', version))) stop('Production deployment failed and was rolled back automatically.');
  ok('Production is live: http://localhost:' + config('production').port);
  console.log('\n' + green(bold('Release v' + version + ' completed.')) + '\n');
}

async function deployCmd(env, version) {
  if (ENVS.indexOf(env) < 0) stop('Environment must be staging or production');
  version = version || pkgVersion();
  console.log(bold('\nDeploy v' + version + ' to ' + env));
  if (!(await deployTo(env, version))) stop('Deployment failed.');
  ok('Done');
}

async function rollback(env) {
  if (ENVS.indexOf(env) < 0) stop('Environment must be staging or production');
  const s = state(env);
  console.log(bold('\nRollback ' + env));
  if (!s.previous) stop('There is no previous version to roll back to.');
  info('Detect & decide: release lead approved rolling ' + env + ' back from v' + s.current + ' to v' + s.previous);
  const from = s.current, to = s.previous;
  await stopServer(env);
  info('Roll back: starting last good version v' + to + ' (POS terminals keep selling offline meanwhile)');
  startServer(env, to);
  if (!(await verify(env, to))) stop('Rollback target is unhealthy. Escalate to the engineering team.');
  const n = state(env); n.current = to; n.previous = from; setState(env, n);
  history(env, 'ROLLBACK from v' + from + ' to v' + to);
  ok('Verified: ' + env + ' is back on v' + to + '. Data was kept. Next: fix v' + from + ' in staging and record the lesson.');
}

async function status() {
  console.log(bold('\nSWIFT-POS environments'));
  for (const env of ENVS) {
    const s = state(env);
    const port = config(env).port;
    let live = 'not running';
    try { const h = await getJson('http://localhost:' + port + '/health'); if (h.status === 200) live = green('healthy, v' + h.body.version); } catch (e) { live = red('not running'); }
    console.log('  ' + env.toUpperCase().padEnd(11) + ' http://localhost:' + port + '   current: v' + (s.current || '-') + '   previous: v' + (s.previous || '-') + '   ' + live);
  }
  console.log('  Repo version (package.json): v' + pkgVersion() + '\n');
}

function showHistory() {
  const f = path.join(RUNTIME, 'history.log');
  console.log(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 'No releases yet.');
}

async function startAll() {
  for (const env of ENVS) {
    const s = state(env);
    if (!s.current) { warn(env + ' has no deployed version yet'); continue; }
    await stopServer(env);
    startServer(env, s.current);
    await verify(env, s.current);
  }
}
async function stopAll() {
  for (const env of ENVS) { await stopServer(env); ok(env + ' stopped'); }
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  const rest = process.argv.slice(3);
  try {
    if (cmd === 'release') await release(rest);
    else if (cmd === 'deploy') await deployCmd(a, b);
    else if (cmd === 'rollback') await rollback(a || 'production');
    else if (cmd === 'status') await status();
    else if (cmd === 'history') showHistory();
    else if (cmd === 'start') await startAll();
    else if (cmd === 'stop') await stopAll();
    else { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].split('/*')[1]); process.exit(1); }
  } catch (e) {
    if (e instanceof PipelineError) { console.log('\n' + red(bold('PIPELINE STOPPED: ')) + e.message + '\n'); process.exit(1); }
    throw e;
  }
}
main();
