// Regression tests for the patient test-pass fixes (supplements imports, trial 401, log privacy).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { verifyToken, isAuthError, hash, normalizeEmail, normalizePhone } = require('./auth-utils');
const logPrivacy = require('./log-privacy');

const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
const response = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(b) { this.body = b; return this; } });
const registration = marker => {
  const start = source.indexOf(marker);
  assert.ok(start > 0, marker);
  return source.slice(start, source.indexOf('\n});', start) + 4);
};

test('/api/supplements helpers are imported from ./neon (was a 500: not defined)', async () => {
  const neonSource = fs.readFileSync(path.join(__dirname, 'neon.js'), 'utf8');
  const neonExports = neonSource.slice(neonSource.indexOf('module.exports'));
  const importBlock = source.slice(source.indexOf('const { \n  saveMedicationContribution'), source.indexOf("} = require('./neon');") + 22);
  for (const name of ['saveUserSupplement', 'getUserSupplements', 'saveSupplementContribution', 'getSupplementContributions']) {
    assert.match(importBlock, new RegExp(`\\b${name}\\b`), name);
    assert.match(neonExports, new RegExp(`\\b${name}\\b`), name);
    assert.match(neonSource, new RegExp(`async function ${name}\\(`), name);
  }
  // GET handler runs end to end with the helper in scope.
  let handler;
  vm.runInNewContext(registration("app.get('/api/supplements'"), {
    app: { get(_p, _mw, cb) { handler = cb; } }, verifyUser() {},
    getUserSupplements: async uid => [{ id: 1, uid }], console: { log() {}, error() {} },
  });
  const res = response();
  await handler({ userId: 'u1' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.count, 1);
});

test('/api/trial/eligibility (and other trial/subscription routes) return 401, not 500, without a token', async () => {
  for (const marker of ["app.post('/api/trial/eligibility'", "app.post('/api/trial/start'", "app.post('/api/subscription/cancel'", "app.post('/api/subscription/resubscribe'"]) {
    let handler;
    vm.runInNewContext(registration(marker), {
      app: { post(_p, cb) { handler = cb; } }, verifyToken, isAuthError, hash, normalizeEmail, normalizePhone,
      neonClient: () => { throw new Error('db must not be reached'); }, console: { log() {}, error() {}, warn() {} },
      process: { env: {} },
    });
    const res = response();
    await handler({ headers: {}, body: {} }, res);
    assert.equal(res.statusCode, 401, marker);
    assert.equal(res.body.ok, false, marker);
    assert.ok(!('message' in res.body) || !/token provided|stack/i.test(res.body.message), marker);
  }
});

test('log privacy: log/info/debug are silenced; warn/error keep labels and metadata only', () => {
  const lines = [];
  const target = { log() {}, info() {}, debug() {}, warn: (...a) => lines.push(['warn', a]), error: (...a) => lines.push(['error', a]) };
  assert.equal(logPrivacy.installLogPrivacy({ env: { NODE_ENV: 'production' }, target }), true);
  target.log('Final AI response:', 'Tu presión 150/95 se considera alta');
  target.info('prompt', { content: 'secret health text' });
  target.error('❌ Failed to save supplement for ana@example.com:', Object.assign(new Error('insert "Metformina 850" failed'), { code: '23505' }));
  target.warn('Alfred request failed', { status: 503, code: 'provider_failure', content: 'Mi glucosa es 180' }, 'raw reply text');
  assert.equal(lines.length, 2);
  const flat = JSON.stringify(lines);
  for (const leaked of ['150/95', 'secret health text', 'Metformina', 'ana@example.com', 'Mi glucosa', 'raw reply text']) assert.ok(!flat.includes(leaked), leaked);
  assert.deepEqual(lines[0][1][1], { name: 'Error', code: '23505' });
  assert.deepEqual(lines[1][1][1], { status: 503, code: 'provider_failure' });
  assert.equal(lines[1][1][2], '[redacted]');
});

test('log privacy can be disabled only for local verbose debugging, never in production', () => {
  const t = () => ({ log() {}, info() {}, debug() {}, warn() {}, error() {} });
  assert.equal(logPrivacy.installLogPrivacy({ env: { LOG_VERBOSE: '1', NODE_ENV: 'development' }, target: t() }), false);
  assert.equal(logPrivacy.installLogPrivacy({ env: { LOG_VERBOSE: '1', NODE_ENV: 'production' }, target: t() }), true);
});

test('request logger writes method, route pattern, status and timing only', () => {
  let written = '';
  const out = { write: s => { written += s; } };
  const listeners = {};
  const req = { method: 'POST', baseUrl: '', route: { path: '/api/users/:userId' }, originalUrl: '/api/users/abc?token=x', body: { message: 'Mi presión es 150/95' } };
  const res = { statusCode: 200, on: (ev, fn) => { listeners[ev] = fn; } };
  let nexted = false;
  logPrivacy.requestLogger(out)(req, res, () => { nexted = true; });
  listeners.finish();
  assert.equal(nexted, true);
  const line = JSON.parse(written);
  assert.equal(line.method, 'POST'); assert.equal(line.route, '/api/users/:userId'); assert.equal(line.status, 200);
  assert.equal(typeof line.ms, 'number');
  assert.ok(!written.includes('150/95') && !written.includes('abc') && !written.includes('token'));
  assert.equal(logPrivacy.routeOf({ path: '/api/users/u8f3k2/profile' }), '/api/users/:id/profile');
  assert.equal(logPrivacy.routeOf({ path: '/ask' }), '/ask');
});

test('index.js no longer logs AI prompts/replies or request bodies', () => {
  for (const pattern of [/console\.log\('Final AI response:', text\)/, /console\.log\('AI response:', \{ content/, /Test tools endpoint called with:', req\.body/, /len=\$\{JSON\.stringify\(req\.body/]) {
    assert.doesNotMatch(source, pattern);
  }
  assert.match(source, /logPrivacy\.installLogPrivacy\(\)/);
  assert.match(source, /app\.use\(logPrivacy\.requestLogger\(\)\)/);
});
