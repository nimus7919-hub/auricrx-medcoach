// Shared RevenueCat webhook handler for AuricRX MedCoach (patient) and AuricRX Medicos (doctor).
//
// Routing:
// - Both apps set appUserID to the Firebase UID and set subscriber attribute `app=patient` or `app=doctor`.
// - Entitlement IDs also disambiguate: patient uses `premium`, doctor uses `doctor_pro`.
// - Patient events update Neon `user_profiles` idempotently.
// - Doctor events are routed to a stub (metadata logging only) until Atlas supplies the Firestore plan field.
//
// Privacy: log metadata only (eventId, eventType, appTarget, store, environment, plan). Never log emails, names, or tokens.

const crypto = require('crypto');

const PATIENT_ENTITLEMENT_ID = 'premium';
const DOCTOR_ENTITLEMENT_ID = 'doctor_pro';

const SUPPORTED_EVENTS = new Set([
  'INITIAL_PURCHASE',
  'RENEWAL',
  'CANCELLATION',
  'EXPIRATION',
  'BILLING_ISSUE',
  'PRODUCT_CHANGE',
  'UNCANCELLATION',
]);

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verify the Authorization header against REVENUECAT_WEBHOOK_AUTH.
 * Accepts either an exact match with the configured secret or `Bearer <secret>`
 * when the configured secret does not already include the `Bearer ` prefix.
 */
function verifyWebhookAuth(authHeader, expectedSecret) {
  const expected = typeof expectedSecret === 'string' ? expectedSecret.trim() : '';
  if (!expected) {
    return { ok: false, status: 503, error: 'webhook_auth_not_configured' };
  }
  const provided = typeof authHeader === 'string' ? authHeader.trim() : '';
  if (!provided) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  if (timingSafeEqualString(provided, expected)) {
    return { ok: true };
  }
  if (!expected.toLowerCase().startsWith('bearer ') && timingSafeEqualString(provided, `Bearer ${expected}`)) {
    return { ok: true };
  }
  return { ok: false, status: 401, error: 'unauthorized' };
}

function getEntitlementIds(event) {
  const ids = [];
  if (Array.isArray(event?.entitlement_ids)) {
    for (const id of event.entitlement_ids) {
      if (typeof id === 'string' && id.trim()) ids.push(id.trim());
    }
  }
  if (typeof event?.entitlement_id === 'string' && event.entitlement_id.trim()) {
    const single = event.entitlement_id.trim();
    if (!ids.includes(single)) ids.push(single);
  }
  return ids;
}

/**
 * Route an event to 'doctor' or 'patient' using subscriber attribute `app` and/or entitlement IDs.
 */
function resolveAppTarget(event) {
  const attrApp = event?.subscriber_attributes?.app?.value;
  if (typeof attrApp === 'string') {
    const normalized = attrApp.trim().toLowerCase();
    if (normalized === 'doctor') return 'doctor';
    if (normalized === 'patient') return 'patient';
  }
  const entitlementIds = getEntitlementIds(event);
  if (entitlementIds.some((id) => id === DOCTOR_ENTITLEMENT_ID || id.startsWith('doctor_'))) {
    return 'doctor';
  }
  if (entitlementIds.includes(PATIENT_ENTITLEMENT_ID)) {
    return 'patient';
  }
  return 'patient';
}

function toDateOrNull(ms) {
  if (ms === null || ms === undefined) return null;
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n);
}

/**
 * Pure mapper from a RevenueCat webhook event to a Neon user_profiles update descriptor.
 */
function mapEventToProfileUpdate(event, now = Date.now()) {
  const type = String(event?.type || '').toUpperCase();
  if (!SUPPORTED_EVENTS.has(type)) {
    return null;
  }

  const expirationAt = toDateOrNull(event.expiration_at_ms);
  const graceExpirationAt = toDateOrNull(event.grace_period_expiration_at_ms);
  const eventTimestamp = toDateOrNull(event.event_timestamp_ms) || new Date(now);
  const entitlementIds = getEntitlementIds(event);
  const entitlementId = entitlementIds.includes(PATIENT_ENTITLEMENT_ID)
    ? PATIENT_ENTITLEMENT_ID
    : (entitlementIds[0] || PATIENT_ENTITLEMENT_ID);
  const productId = typeof event.product_id === 'string' ? event.product_id : null;
  const store = typeof event.store === 'string' ? event.store : null;

  const base = {
    eventType: type,
    entitlementId,
    productId,
    store,
    eventTimestamp,
    clearCancellation: false,
    clearBillingIssue: false,
    subscriptionCancelledAt: null,
    billingIssueAt: null,
  };

  switch (type) {
    case 'INITIAL_PURCHASE':
    case 'RENEWAL':
    case 'PRODUCT_CHANGE':
    case 'UNCANCELLATION':
      return {
        ...base,
        plan: 'pro',
        currentPeriodEnd: expirationAt,
        clearCancellation: true,
        clearBillingIssue: true,
      };

    case 'CANCELLATION': {
      // User disabled auto-renew; keep pro access until the paid period ends.
      const stillActive = expirationAt !== null && expirationAt.getTime() > now;
      return {
        ...base,
        plan: stillActive ? 'pro' : 'expired',
        currentPeriodEnd: expirationAt,
        subscriptionCancelledAt: eventTimestamp,
      };
    }

    case 'BILLING_ISSUE': {
      // Payment failed and the store is retrying during its grace period.
      // Keep pro access until RevenueCat emits EXPIRATION or RENEWAL.
      const effectiveEnd =
        graceExpirationAt && (!expirationAt || graceExpirationAt.getTime() > expirationAt.getTime())
          ? graceExpirationAt
          : expirationAt;
      return {
        ...base,
        plan: 'pro',
        currentPeriodEnd: effectiveEnd,
        billingIssueAt: eventTimestamp,
      };
    }

    case 'EXPIRATION':
      return {
        ...base,
        plan: 'expired',
        currentPeriodEnd: expirationAt,
        clearBillingIssue: true,
      };

    default:
      return null;
  }
}

/**
 * Additive-only schema migration for RevenueCat webhook fields and idempotency log.
 */
async function ensureSchema(sql) {
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS revenuecat_app_user_id TEXT`;
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS revenuecat_product_id TEXT`;
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS revenuecat_store TEXT`;
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS revenuecat_entitlement_id TEXT`;
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS revenuecat_billing_issue_at TIMESTAMPTZ`;
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS revenuecat_last_event_id TEXT`;
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS revenuecat_last_event_at TIMESTAMPTZ`;
  await sql`CREATE TABLE IF NOT EXISTS revenuecat_webhook_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    app_target TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
}

/**
 * Doctor app RevenueCat webhook handler stub.
 *
 * TODO(Atlas): Replace this stub once Atlas provides the exact Firestore doctor profile
 * plan field required by doctor Firestore security rules. Do not guess that field.
 */
function handleDoctorRevenueCatEvent(event, meta, logger = console) {
  logger.log('[revenuecat-webhook] doctor event received (stub, metadata only)', {
    eventId: meta.eventId,
    eventType: meta.eventType,
    appTarget: 'doctor',
    entitlementIds: meta.entitlementIds,
    store: meta.store,
    environment: meta.environment,
  });
  return { ok: true, appTarget: 'doctor', handled: 'stub' };
}

/**
 * Process a RevenueCat webhook request.
 */
async function processRevenueCatWebhook({ body, authHeader, env = process.env, sql, now = Date.now(), logger = console }) {
  const auth = verifyWebhookAuth(authHeader, env.REVENUECAT_WEBHOOK_AUTH);
  if (!auth.ok) {
    logger.warn('[revenuecat-webhook] auth rejected', { status: auth.status, error: auth.error });
    return { status: auth.status, body: { ok: false, error: auth.error } };
  }

  const event = body && typeof body === 'object' ? body.event : null;
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
    return { status: 400, body: { ok: false, error: 'invalid_event_payload' } };
  }

  const eventId = typeof event.id === 'string' && event.id.trim() ? event.id.trim() : null;
  const eventType = event.type.trim().toUpperCase();
  const appTarget = resolveAppTarget(event);
  const entitlementIds = getEntitlementIds(event);
  const meta = {
    eventId,
    eventType,
    appTarget,
    entitlementIds,
    store: typeof event.store === 'string' ? event.store : null,
    environment: typeof event.environment === 'string' ? event.environment : null,
  };

  if (!SUPPORTED_EVENTS.has(eventType)) {
    logger.log('[revenuecat-webhook] ignored unsupported event type', meta);
    return { status: 200, body: { ok: true, ignored: true, eventType, appTarget } };
  }

  // Idempotency check by RevenueCat event.id
  if (eventId && sql) {
    const inserted = await sql`
      INSERT INTO revenuecat_webhook_events (event_id, event_type, app_target)
      VALUES (${eventId}, ${eventType}, ${appTarget})
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
    `;
    if (inserted.length === 0) {
      logger.log('[revenuecat-webhook] duplicate event skipped', meta);
      return { status: 200, body: { ok: true, duplicate: true, eventType, appTarget } };
    }
  }

  if (appTarget === 'doctor') {
    const result = handleDoctorRevenueCatEvent(event, meta, logger);
    return { status: 200, body: result };
  }

  // Patient event -> update Neon user_profiles keyed by Firebase UID (app_user_id)
  const appUserId = typeof event.app_user_id === 'string' ? event.app_user_id.trim() : '';
  if (!appUserId || appUserId.startsWith('$RCAnonymousID:')) {
    logger.warn('[revenuecat-webhook] patient event missing Firebase UID (anonymous or empty)', meta);
    return { status: 200, body: { ok: true, ignored: true, reason: 'anonymous_or_missing_uid', appTarget } };
  }

  const mapped = mapEventToProfileUpdate(event, now);
  if (!mapped) {
    return { status: 200, body: { ok: true, ignored: true, eventType, appTarget } };
  }

  const updated = await sql`
    UPDATE user_profiles
    SET
      plan = ${mapped.plan},
      current_period_end = COALESCE(${mapped.currentPeriodEnd}, current_period_end),
      subscription_cancelled_at = CASE
        WHEN ${mapped.clearCancellation} THEN NULL
        WHEN ${mapped.subscriptionCancelledAt} IS NOT NULL THEN ${mapped.subscriptionCancelledAt}
        ELSE subscription_cancelled_at
      END,
      revenuecat_app_user_id = ${appUserId},
      revenuecat_product_id = COALESCE(${mapped.productId}, revenuecat_product_id),
      revenuecat_store = COALESCE(${mapped.store}, revenuecat_store),
      revenuecat_entitlement_id = COALESCE(${mapped.entitlementId}, revenuecat_entitlement_id),
      revenuecat_billing_issue_at = CASE
        WHEN ${mapped.clearBillingIssue} THEN NULL
        WHEN ${mapped.billingIssueAt} IS NOT NULL THEN ${mapped.billingIssueAt}
        ELSE revenuecat_billing_issue_at
      END,
      revenuecat_last_event_id = COALESCE(${eventId}, revenuecat_last_event_id),
      revenuecat_last_event_at = ${mapped.eventTimestamp}
    WHERE user_id = ${appUserId}
      AND (revenuecat_last_event_at IS NULL OR revenuecat_last_event_at <= ${mapped.eventTimestamp})
    RETURNING user_id, plan, current_period_end
  `;

  logger.log('[revenuecat-webhook] patient event processed', {
    ...meta,
    plan: mapped.plan,
    updated: updated.length > 0,
  });

  return {
    status: 200,
    body: {
      ok: true,
      appTarget: 'patient',
      eventType,
      plan: mapped.plan,
      updated: updated.length > 0,
    },
  };
}

module.exports = {
  PATIENT_ENTITLEMENT_ID,
  DOCTOR_ENTITLEMENT_ID,
  SUPPORTED_EVENTS,
  verifyWebhookAuth,
  resolveAppTarget,
  mapEventToProfileUpdate,
  handleDoctorRevenueCatEvent,
  ensureSchema,
  processRevenueCatWebhook,
};
