const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('./index'), 'utf8');

function response() {
  return {
    statusCode: 200,
    status(n) { this.statusCode = n; return this; },
    json(body) { this.body = body; return this; },
  };
}

function loadVerifyUser(profile, updates) {
  const start = source.indexOf('async function verifyUser(');
  const code = source.slice(start, source.indexOf('\n}\n', start) + 3);
  const neonClient = async (strings) => {
    const text = strings.join('?');
    if (/^\s*SELECT \* FROM user_profiles/.test(text)) return profile ? [profile] : [];
    if (/UPDATE user_profiles/.test(text)) { updates.push(text); return []; }
    return [];
  };
  return vm.runInNewContext('(' + code.trim() + ')', {
    console: { log() {}, error() {} },
    verifyToken: async () => ({ uid: 'user-1', email: null }),
    neonClient,
    errorBody: (code, extra = {}) => ({ ok: false, code, error: code, ...extra }),
    isAuthError: () => false,
  });
}

async function run(profile) {
  const updates = [];
  const verifyUser = loadVerifyUser(profile, updates);
  const req = { headers: { authorization: 'Bearer good' }, body: {}, query: {}, params: {} };
  const res = response();
  let nextCalled = false;
  await verifyUser(req, res, () => { nextCalled = true; });
  return { res, nextCalled, updates, req };
}

const day = 86400000;

test('expired account within grace continues on the free tier (no 401)', async () => {
  const { res, nextCalled, req } = await run({ user_id: 'user-1', plan: 'expired', grace_expires_at: new Date(Date.now() + day).toISOString() });
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(req.profile.plan, 'expired');
});

test('expired account past the grace period still continues on the free tier (no 401)', async () => {
  const { res, nextCalled } = await run({ user_id: 'user-1', plan: 'expired', grace_expires_at: new Date(Date.now() - day).toISOString() });
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test('trial that just ended is marked expired but the request continues', async () => {
  const { res, nextCalled, updates, req } = await run({ user_id: 'user-1', plan: 'trial', trial_end: new Date(Date.now() - day).toISOString() });
  assert.equal(updates.length, 1);
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(req.profile.plan, 'expired');
});

test('active trial and pro still pass', async () => {
  const trial = await run({ user_id: 'user-1', plan: 'trial', trial_end: new Date(Date.now() + day).toISOString() });
  assert.equal(trial.nextCalled, true);
  const pro = await run({ user_id: 'user-1', plan: 'pro' });
  assert.equal(pro.nextCalled, true);
});

test('accounts marked deleted stay blocked with 403, not 401', async () => {
  const { res, nextCalled } = await run({ user_id: 'user-1', plan: 'deleted' });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'ACCOUNT_DELETED');
});
