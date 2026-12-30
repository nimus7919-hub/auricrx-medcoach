const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  DAY_MS,
  decideAccountAction,
  isCleanupEnabled,
  runInactiveAccountCleanup,
  touchActivity,
  warningEmail,
} = require('./inactive-account-cleanup');

const NOW = Date.parse('2027-06-01T00:00:00Z');
const BASELINE = Date.parse('2026-12-30T20:00:00Z'); // deploy date
const daysAgo = (n, from = NOW) => new Date(from - n * DAY_MS).toISOString();

const freeProfile = (extra = {}) => ({
  user_id: 'free-user-1', email: null, language: 'es', plan: 'expired',
  trial_end: daysAgo(300), current_period_end: null, last_active_at: null, inactivity_warned_at: null, ...extra,
});
const normalAuth = { email: 'person@example.com', customClaims: {} };
const decide = (profile, extra = {}, opts = {}) =>
  decideAccountAction({ profile, authUser: normalAuth, isDoctor: false, ...extra }, { now: NOW, baselineAt: BASELINE, ...opts });

test('120-day threshold: inactive at 120 days, not at 119', () => {
  assert.equal(decide(freeProfile({ last_active_at: daysAgo(119) })).action, 'skip');
  assert.equal(decide(freeProfile({ last_active_at: daysAgo(120) })).action, 'warn');
  assert.equal(decide(freeProfile({ last_active_at: daysAgo(200) })).reason, 'inactive_not_warned');
});

test('first run after deploy: accounts with no activity record count from the deploy date', () => {
  const justDeployed = BASELINE + 1 * DAY_MS;
  assert.equal(decide(freeProfile(), {}, { now: justDeployed }).reason, 'active_recently');
  const at119 = BASELINE + 119 * DAY_MS;
  assert.equal(decide(freeProfile(), {}, { now: at119 }).action, 'skip');
  const at120 = BASELINE + 120 * DAY_MS;
  assert.equal(decide(freeProfile(), {}, { now: at120 }).action, 'warn');
  // An old activity record from before deploy also counts from deploy.
  assert.equal(decide(freeProfile({ last_active_at: daysAgo(400, BASELINE) }), {}, { now: at119 }).action, 'skip');
  // No baseline recorded: never act.
  assert.equal(decide(freeProfile({ last_active_at: daysAgo(400) }), {}, { baselineAt: null }).reason, 'no_baseline');
});

test('14-day post-warning wait: delete only 14 days after warned_at', () => {
  const inactive = { last_active_at: daysAgo(200) };
  assert.equal(decide(freeProfile({ ...inactive, inactivity_warned_at: daysAgo(13) })).reason, 'waiting_after_warning');
  assert.equal(decide(freeProfile({ ...inactive, inactivity_warned_at: daysAgo(14) })).action, 'delete');
  // A warning from before the last activity does not count.
  assert.equal(decide(freeProfile({ last_active_at: daysAgo(130), inactivity_warned_at: daysAgo(150) })).action, 'warn');
});

test('exclusions: active paid, active trial, demo accounts, doctors, admins', () => {
  const old = { last_active_at: daysAgo(300), inactivity_warned_at: daysAgo(30) };
  assert.equal(decide(freeProfile({ ...old, plan: 'pro', current_period_end: daysAgo(-10) })).reason, 'active_paid_subscription');
  assert.equal(decide(freeProfile({ ...old, plan: 'trial', trial_end: daysAgo(-3) })).reason, 'active_trial');
  assert.equal(decide(freeProfile({ ...old, plan: 'trial', trial_end: null })).reason, 'active_trial');
  // expired pro is a free account and is eligible
  assert.equal(decide(freeProfile({ ...old, plan: 'pro', current_period_end: daysAgo(50) })).action, 'delete');
  for (const uid of ['EsxlesWxhuOWExF8tMWAAav8eOq2', 'GEo6APHipsPUlBcVcCr1ABuWQZN2', 'applereview62a1b9adf3d84e1ca']) {
    assert.equal(decide(freeProfile({ ...old, user_id: uid })).reason, 'protected_demo');
  }
  assert.equal(decide(freeProfile(old), { isDoctor: true }).reason, 'doctor_account');
  assert.equal(decide(freeProfile(old), { authUser: { email: 'doc@example.com', customClaims: { admin: true } } }).reason, 'admin_or_doctor_claim');
  assert.equal(decide(freeProfile(old), { authUser: { email: 'admin+doctor-review@example.com', customClaims: {} } }).reason, 'admin_or_demo_email');
  assert.equal(decide(freeProfile(old), { authUser: { email: 'admin@example.com', customClaims: {} } }).reason, 'admin_or_demo_email');
  assert.equal(decide(freeProfile(old), { authUser: null }).reason, 'auth_user_unknown');
});

function fakeSql(profiles, baseline = new Date(BASELINE).toISOString()) {
  const calls = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    calls.push({ text, values });
    if (/FROM inactive_cleanup_state/.test(text)) return baseline ? [{ baseline_at: baseline }] : [];
    if (/SELECT user_id, email, language/.test(text) && /WHERE user_id/.test(text)) return profiles.filter(p => p.user_id === values[0]);
    if (/SELECT user_id, email, language/.test(text)) return profiles;
    return [];
  };
  sql.calls = calls;
  return sql;
}

const deps = (sql, extra = {}) => ({
  sql,
  now: NOW,
  getAuthUser: async () => normalAuth,
  isDoctor: async () => false,
  sendWarning: null,
  deleteAccount: async () => {},
  ...extra,
});

test('no deletion without a sent warning: no email sender means no warned_at and no delete', async () => {
  const sql = fakeSql([freeProfile({ last_active_at: daysAgo(300) })]);
  const deleted = [];
  const summary = await runInactiveAccountCleanup(deps(sql, { deleteAccount: async uid => deleted.push(uid) }));
  assert.equal(summary.warningNotSent, 1);
  assert.equal(summary.warned, 0);
  assert.equal(deleted.length, 0);
  assert.equal(sql.calls.some(c => /SET inactivity_warned_at = NOW\(\)/.test(c.text)), false);
});

test('a failed warning email does not record warned_at', async () => {
  const sql = fakeSql([freeProfile({ last_active_at: daysAgo(300) })]);
  const summary = await runInactiveAccountCleanup(deps(sql, { sendWarning: async () => ({ sent: false }) }));
  assert.equal(summary.warningNotSent, 1);
  assert.equal(sql.calls.some(c => /SET inactivity_warned_at = NOW\(\)/.test(c.text)), false);
});

test('a sent warning records warned_at once and does not delete yet', async () => {
  const sql = fakeSql([freeProfile({ last_active_at: daysAgo(300) })]);
  const sent = [];
  const deleted = [];
  const summary = await runInactiveAccountCleanup(deps(sql, {
    sendWarning: async (to, msg) => { sent.push({ to, msg }); return { sent: true }; },
    deleteAccount: async uid => deleted.push(uid),
  }));
  assert.equal(summary.warned, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg.subject, /14 días/);
  assert.equal(deleted.length, 0);
});

test('warned 14+ days ago and still inactive: deleted through the shared deletion path', async () => {
  const sql = fakeSql([freeProfile({ last_active_at: daysAgo(300), inactivity_warned_at: daysAgo(15) })]);
  const deleted = [];
  const summary = await runInactiveAccountCleanup(deps(sql, { deleteAccount: async uid => deleted.push(uid) }));
  assert.equal(summary.deleted, 1);
  assert.deepEqual(deleted, ['free-user-1']);
});

test('no deletion on the first run after deploy, even with no activity records', async () => {
  const sql = fakeSql([freeProfile(), freeProfile({ user_id: 'free-user-2', inactivity_warned_at: daysAgo(60) })]);
  const deleted = [];
  const summary = await runInactiveAccountCleanup(deps(sql, { now: BASELINE + 60 * 60 * 1000, deleteAccount: async uid => deleted.push(uid) }));
  assert.equal(deleted.length, 0);
  assert.equal(summary.warned, 0);
  assert.equal(summary.skipped, 2);
});

test('login/activity resets the warning and updates last_active_at (throttled)', async () => {
  const sql = fakeSql([]);
  await touchActivity(sql, 'reset-user-1');
  const update = sql.calls.find(c => /UPDATE user_profiles SET last_active_at = NOW\(\), inactivity_warned_at = NULL/.test(c.text));
  assert.ok(update, 'activity update clears inactivity_warned_at');
  await touchActivity(sql, 'reset-user-1');
  assert.equal(sql.calls.filter(c => /UPDATE user_profiles SET last_active_at/.test(c.text)).length, 1, 'second call within throttle window is skipped');
  // After reset, the account is active again.
  assert.equal(decide(freeProfile({ last_active_at: new Date(NOW).toISOString(), inactivity_warned_at: null })).reason, 'active_recently');
});

test('kill switch defaults to enabled and false turns it off', () => {
  assert.equal(isCleanupEnabled({}), true);
  assert.equal(isCleanupEnabled({ INACTIVE_ACCOUNT_CLEANUP_ENABLED: 'false' }), false);
  assert.equal(isCleanupEnabled({ INACTIVE_ACCOUNT_CLEANUP_ENABLED: 'true' }), true);
});

test('warning email is es-MX by default and en for English accounts', () => {
  assert.match(warningEmail('es').subject, /eliminará/);
  assert.match(warningEmail(null).subject, /eliminará/);
  assert.match(warningEmail('en').subject, /deleted in 14 days/);
});

test('old expired-account cleanup endpoint no longer deletes', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('./index'), 'utf8');
  const start = source.indexOf("app.post('/api/admin/cleanup-expired-accounts'");
  const block = source.slice(start, source.indexOf('\n});', start));
  assert.equal(/DELETE FROM/.test(block), false);
  assert.match(block, /expired_account_cleanup_disabled/);
});

test('exclusions: active RevenueCat subscribers (period end or billing-issue grace) are never warned or deleted', () => {
  const rcActive = freeProfile({
    plan: 'pro',
    current_period_end: new Date(NOW + 10 * DAY_MS).toISOString(),
    revenuecat_entitlement_id: 'premium',
    last_active_at: daysAgo(200),
  });
  assert.deepEqual(
    decideAccountAction({ profile: rcActive, authUser: normalAuth, isDoctor: false }, { now: NOW, baselineAt: BASELINE }),
    { action: 'skip', reason: 'active_paid_subscription' }
  );

  const rcBillingGrace = freeProfile({
    plan: 'pro',
    current_period_end: daysAgo(1),
    revenuecat_entitlement_id: 'premium',
    revenuecat_billing_issue_at: daysAgo(1),
    last_active_at: daysAgo(200),
  });
  assert.deepEqual(
    decideAccountAction({ profile: rcBillingGrace, authUser: normalAuth, isDoctor: false }, { now: NOW, baselineAt: BASELINE }),
    { action: 'skip', reason: 'active_paid_subscription' }
  );
});
