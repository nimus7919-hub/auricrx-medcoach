const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  verifyWebhookAuth,
  resolveAppTarget,
  mapEventToProfileUpdate,
  processRevenueCatWebhook,
  ensureSchema,
} = require('./revenuecat-webhook');

const NOW = Date.parse('2027-01-15T12:00:00Z');
const FUTURE_MS = Date.parse('2027-02-15T12:00:00Z');
const GRACE_MS = Date.parse('2027-02-22T12:00:00Z');
const PAST_MS = Date.parse('2027-01-01T12:00:00Z');

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

function makeFakeSql(initialProfiles = []) {
  const events = new Set();
  const profiles = new Map(initialProfiles.map((p) => [p.user_id, { ...p }]));
  const queries = [];

  const sql = async (strings, ...values) => {
    const q = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push({ q, values });

    if (q.startsWith('ALTER TABLE') || q.startsWith('CREATE TABLE')) {
      return [];
    }

    if (q.startsWith('INSERT INTO revenuecat_webhook_events')) {
      const [eventId] = values;
      if (events.has(eventId)) return [];
      events.add(eventId);
      return [{ event_id: eventId }];
    }

    if (q.startsWith('UPDATE user_profiles')) {
      const [
        plan,
        currentPeriodEnd,
        clearCancellation,
        cancelledAtCheck,
        cancelledAtVal,
        appUserId,
        productId,
        store,
        entitlementId,
        clearBillingIssue,
        billingIssueCheck,
        billingIssueVal,
        eventId,
        eventTimestamp,
        whereUid,
        whereEventTs,
      ] = values;
      const row = profiles.get(whereUid);
      if (!row) return [];
      if (row.revenuecat_last_event_at && new Date(row.revenuecat_last_event_at).getTime() > new Date(whereEventTs).getTime()) {
        return [];
      }
      row.plan = plan;
      if (currentPeriodEnd !== null) row.current_period_end = currentPeriodEnd;
      if (clearCancellation) row.subscription_cancelled_at = null;
      else if (cancelledAtCheck !== null) row.subscription_cancelled_at = cancelledAtVal;
      row.revenuecat_app_user_id = appUserId;
      if (productId !== null) row.revenuecat_product_id = productId;
      if (store !== null) row.revenuecat_store = store;
      if (entitlementId !== null) row.revenuecat_entitlement_id = entitlementId;
      if (clearBillingIssue) row.revenuecat_billing_issue_at = null;
      else if (billingIssueCheck !== null) row.revenuecat_billing_issue_at = billingIssueVal;
      if (eventId !== null) row.revenuecat_last_event_id = eventId;
      row.revenuecat_last_event_at = eventTimestamp;
      return [{ user_id: row.user_id, plan: row.plan, current_period_end: row.current_period_end }];
    }

    return [];
  };

  return { sql, profiles, events, queries };
}

test('verifyWebhookAuth rejects missing config (503), missing header (401), and wrong secret (401)', () => {
  assert.equal(verifyWebhookAuth('Bearer secret', '').status, 503);
  assert.equal(verifyWebhookAuth('', 'my-secret').status, 401);
  assert.equal(verifyWebhookAuth('Bearer wrong', 'my-secret').status, 401);
  assert.equal(verifyWebhookAuth('my-secret', 'my-secret').ok, true);
  assert.equal(verifyWebhookAuth('Bearer my-secret', 'my-secret').ok, true);
  assert.equal(verifyWebhookAuth('Bearer my-secret', 'Bearer my-secret').ok, true);
});

test('resolveAppTarget routes by subscriber attribute app=doctor|patient and entitlement IDs', () => {
  assert.equal(resolveAppTarget({ subscriber_attributes: { app: { value: 'doctor' } }, entitlement_ids: ['premium'] }), 'doctor');
  assert.equal(resolveAppTarget({ subscriber_attributes: { app: { value: 'patient' } }, entitlement_ids: ['doctor_pro'] }), 'patient');
  assert.equal(resolveAppTarget({ entitlement_ids: ['doctor_pro'] }), 'doctor');
  assert.equal(resolveAppTarget({ entitlement_id: 'doctor_pro' }), 'doctor');
  assert.equal(resolveAppTarget({ entitlement_ids: ['premium'] }), 'patient');
  assert.equal(resolveAppTarget({}), 'patient');
});

test('mapEventToProfileUpdate maps all 7 supported RevenueCat events accurately', () => {
  const baseEvent = {
    app_user_id: 'uid-1',
    product_id: 'auricrx_premium_monthly',
    store: 'PLAY_STORE',
    entitlement_ids: ['premium'],
    expiration_at_ms: FUTURE_MS,
    event_timestamp_ms: NOW,
  };

  for (const type of ['INITIAL_PURCHASE', 'RENEWAL', 'PRODUCT_CHANGE', 'UNCANCELLATION']) {
    const m = mapEventToProfileUpdate({ ...baseEvent, type }, NOW);
    assert.equal(m.plan, 'pro', type);
    assert.equal(m.currentPeriodEnd.getTime(), FUTURE_MS, type);
    assert.equal(m.clearCancellation, true, type);
    assert.equal(m.clearBillingIssue, true, type);
  }

  // CANCELLATION with future period end keeps pro until period end, records cancellation time
  const cancelFuture = mapEventToProfileUpdate({ ...baseEvent, type: 'CANCELLATION', expiration_at_ms: FUTURE_MS }, NOW);
  assert.equal(cancelFuture.plan, 'pro');
  assert.equal(cancelFuture.subscriptionCancelledAt.getTime(), NOW);

  // CANCELLATION with past period end marks expired
  const cancelPast = mapEventToProfileUpdate({ ...baseEvent, type: 'CANCELLATION', expiration_at_ms: PAST_MS }, NOW);
  assert.equal(cancelPast.plan, 'expired');
  assert.equal(cancelPast.subscriptionCancelledAt.getTime(), NOW);

  // BILLING_ISSUE keeps pro and extends period end to grace_period_expiration_at_ms when later
  const billing = mapEventToProfileUpdate({
    ...baseEvent,
    type: 'BILLING_ISSUE',
    expiration_at_ms: FUTURE_MS,
    grace_period_expiration_at_ms: GRACE_MS,
  }, NOW);
  assert.equal(billing.plan, 'pro');
  assert.equal(billing.currentPeriodEnd.getTime(), GRACE_MS);
  assert.equal(billing.billingIssueAt.getTime(), NOW);

  // EXPIRATION drops to expired (free tier) and clears billing issue flag
  const expired = mapEventToProfileUpdate({ ...baseEvent, type: 'EXPIRATION', expiration_at_ms: PAST_MS }, NOW);
  assert.equal(expired.plan, 'expired');
  assert.equal(expired.currentPeriodEnd.getTime(), PAST_MS);
  assert.equal(expired.clearBillingIssue, true);
});

test('processRevenueCatWebhook enforces auth, updates Neon idempotently, and blocks stale out-of-order events', async () => {
  const { sql, profiles } = makeFakeSql([{ user_id: 'firebase-uid-1', plan: 'expired', current_period_end: null }]);
  const env = { REVENUECAT_WEBHOOK_AUTH: 'rc-hook-secret' };

  // Unauthorized
  const unauth = await processRevenueCatWebhook({
    body: { event: { id: 'ev-1', type: 'INITIAL_PURCHASE' } },
    authHeader: 'Bearer nope',
    env,
    sql,
    now: NOW,
    logger: silentLogger,
  });
  assert.equal(unauth.status, 401);

  // Initial purchase -> pro
  const r1 = await processRevenueCatWebhook({
    body: {
      event: {
        id: 'ev-1',
        type: 'INITIAL_PURCHASE',
        app_user_id: 'firebase-uid-1',
        product_id: 'auricrx_premium_monthly',
        store: 'PLAY_STORE',
        entitlement_ids: ['premium'],
        subscriber_attributes: { app: { value: 'patient' } },
        expiration_at_ms: FUTURE_MS,
        event_timestamp_ms: NOW,
      },
    },
    authHeader: 'Bearer rc-hook-secret',
    env,
    sql,
    now: NOW,
    logger: silentLogger,
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.plan, 'pro');
  assert.equal(r1.body.updated, true);
  assert.equal(profiles.get('firebase-uid-1').plan, 'pro');
  assert.equal(profiles.get('firebase-uid-1').revenuecat_store, 'PLAY_STORE');

  // Duplicate event id -> idempotent no-op
  const dup = await processRevenueCatWebhook({
    body: {
      event: {
        id: 'ev-1',
        type: 'INITIAL_PURCHASE',
        app_user_id: 'firebase-uid-1',
        expiration_at_ms: FUTURE_MS,
        event_timestamp_ms: NOW,
      },
    },
    authHeader: 'Bearer rc-hook-secret',
    env,
    sql,
    now: NOW,
    logger: silentLogger,
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);

  // Stale out-of-order EXPIRATION from earlier timestamp does not downgrade newer pro state
  const stale = await processRevenueCatWebhook({
    body: {
      event: {
        id: 'ev-stale',
        type: 'EXPIRATION',
        app_user_id: 'firebase-uid-1',
        entitlement_ids: ['premium'],
        expiration_at_ms: PAST_MS,
        event_timestamp_ms: PAST_MS,
      },
    },
    authHeader: 'Bearer rc-hook-secret',
    env,
    sql,
    now: NOW,
    logger: silentLogger,
  });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.updated, false);
  assert.equal(profiles.get('firebase-uid-1').plan, 'pro');
});

test('processRevenueCatWebhook routes doctor events to stub without touching Neon user_profiles', async () => {
  const { sql, profiles } = makeFakeSql([{ user_id: 'doc-uid-1', plan: 'trial', current_period_end: null }]);
  const logs = [];
  const logger = { log: (...a) => logs.push(a), warn: () => {}, error: () => {} };

  const res = await processRevenueCatWebhook({
    body: {
      event: {
        id: 'ev-doc-1',
        type: 'INITIAL_PURCHASE',
        app_user_id: 'doc-uid-1',
        entitlement_ids: ['doctor_pro'],
        subscriber_attributes: { app: { value: 'doctor' } },
        store: 'APP_STORE',
        environment: 'SANDBOX',
        expiration_at_ms: FUTURE_MS,
        event_timestamp_ms: NOW,
      },
    },
    authHeader: 'Bearer doc-secret',
    env: { REVENUECAT_WEBHOOK_AUTH: 'doc-secret' },
    sql,
    now: NOW,
    logger,
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.appTarget, 'doctor');
  assert.equal(res.body.handled, 'stub');
  // Neon user_profiles must remain untouched
  assert.equal(profiles.get('doc-uid-1').plan, 'trial');
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].appTarget, 'doctor');
});

test('processRevenueCatWebhook ignores anonymous RevenueCat IDs and unsupported event types safely', async () => {
  const { sql } = makeFakeSql([]);
  const env = { REVENUECAT_WEBHOOK_AUTH: 'sec' };

  const anon = await processRevenueCatWebhook({
    body: { event: { id: 'ev-anon', type: 'INITIAL_PURCHASE', app_user_id: '$RCAnonymousID:abc123' } },
    authHeader: 'Bearer sec',
    env,
    sql,
    now: NOW,
    logger: silentLogger,
  });
  assert.equal(anon.status, 200);
  assert.equal(anon.body.ignored, true);

  const testEv = await processRevenueCatWebhook({
    body: { event: { id: 'ev-test', type: 'TEST', app_user_id: 'uid-1' } },
    authHeader: 'Bearer sec',
    env,
    sql,
    now: NOW,
    logger: silentLogger,
  });
  assert.equal(testEv.status, 200);
  assert.equal(testEv.body.ignored, true);
});

test('ensureSchema issues only additive ALTER TABLE / CREATE TABLE IF NOT EXISTS statements', async () => {
  const { sql, queries } = makeFakeSql([]);
  await ensureSchema(sql);
  assert.ok(queries.length >= 8);
  for (const { q } of queries) {
    assert.ok(
      q.includes('ADD COLUMN IF NOT EXISTS') || q.includes('CREATE TABLE IF NOT EXISTS'),
      `Expected additive migration statement, got: ${q}`
    );
  }
});
