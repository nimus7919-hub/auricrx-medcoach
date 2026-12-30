// Inactive free-account cleanup.
//
// Policy (owner decision, Dec 30 2026): free accounts keep their data. An account is inactive
// after 4 months (120 days) without a login or authenticated app activity. An inactive account
// gets ONE warning email; it is deleted only if it is still inactive 14 days after that warning
// was actually sent. Any authenticated activity clears the warning.
//
// Never touched: active paid subscriptions, active trials, the Apple review demo accounts,
// doctor accounts, and admin accounts.
//
// Kill switch: INACTIVE_ACCOUNT_CLEANUP_ENABLED=false turns the daily job off.

const DAY_MS = 24 * 60 * 60 * 1000;
const INACTIVE_DAYS = 120;
const WARNING_WAIT_DAYS = 14;
const ACTIVITY_THROTTLE_MINUTES = 15;

// Apple review demo doctor and demo patient (UIDs are identifiers, not secrets).
const PROTECTED_UIDS = new Set([
  'EsxlesWxhuOWExF8tMWAAav8eOq2', // Apple review demo doctor (admin+doctor-review@)
  'GEo6APHipsPUlBcVcCr1ABuWQZN2', // Apple review demo patient
  'applereview62a1b9adf3d84e1ca',
]);

function toTime(value) {
  if (value === null || value === undefined) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

function isCleanupEnabled(env = process.env) {
  const raw = env.INACTIVE_ACCOUNT_CLEANUP_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') return true; // default on
  return !['false', '0', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

function isProtectedEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return false;
  const [local, domain] = e.split('@');
  if (local === 'admin' || local.startsWith('admin+')) return true; // admin accounts and admin+ review demos
  if (e.includes('doctor-review') || local.includes('applereview')) return true;
  if (domain === 'auricrx.com.mx' && local === 'admin') return true;
  return false;
}

function hasActivePaidSubscription(profile, now) {
  if (profile.plan !== 'pro') return false;
  const end = toTime(profile.current_period_end);
  if (end !== null && end > now) return true;
  // RevenueCat store subscriber in billing retry / grace period (waiting on RENEWAL or EXPIRATION).
  if (toTime(profile.revenuecat_billing_issue_at) !== null) return true;
  // Non-expiring / lifetime store entitlement synced from RevenueCat.
  if (end === null && profile.revenuecat_entitlement_id) return true;
  return false;
}

function hasActiveTrial(profile, now) {
  if (profile.plan !== 'trial') return false;
  const end = toTime(profile.trial_end);
  return end === null || end > now; // a trial not yet started still counts as a trial account
}

/**
 * Decide what to do with one account.
 * account: { profile, authUser: { email, customClaims } | null, isDoctor: boolean }
 * Returns { action: 'skip'|'warn'|'delete', reason }.
 */
function decideAccountAction(account, { now = Date.now(), baselineAt }) {
  const p = account.profile || {};
  const uid = p.user_id;
  const baseline = toTime(baselineAt);
  if (baseline === null) return { action: 'skip', reason: 'no_baseline' };
  if (PROTECTED_UIDS.has(uid)) return { action: 'skip', reason: 'protected_demo' };
  if (account.isDoctor) return { action: 'skip', reason: 'doctor_account' };
  if (!account.authUser) return { action: 'skip', reason: 'auth_user_unknown' };
  const claims = account.authUser.customClaims || {};
  if (claims.admin === true || claims.admin === 'true' || claims.doctor === true) {
    return { action: 'skip', reason: 'admin_or_doctor_claim' };
  }
  if (isProtectedEmail(account.authUser.email) || isProtectedEmail(p.email)) {
    return { action: 'skip', reason: 'admin_or_demo_email' };
  }
  if (p.plan === 'deleted') return { action: 'skip', reason: 'already_deleted' };
  if (hasActivePaidSubscription(p, now)) return { action: 'skip', reason: 'active_paid_subscription' };
  if (hasActiveTrial(p, now)) return { action: 'skip', reason: 'active_trial' };

  // No activity record: count from the deploy baseline, never earlier.
  const lastActive = toTime(p.last_active_at);
  const effectiveLast = lastActive === null ? baseline : Math.max(lastActive, baseline);
  if (now - effectiveLast < INACTIVE_DAYS * DAY_MS) return { action: 'skip', reason: 'active_recently' };

  const warnedAt = toTime(p.inactivity_warned_at);
  // A warning only counts if it was sent during the current inactivity period.
  if (warnedAt === null || warnedAt < effectiveLast) return { action: 'warn', reason: 'inactive_not_warned' };
  if (now - warnedAt < WARNING_WAIT_DAYS * DAY_MS) return { action: 'skip', reason: 'waiting_after_warning' };
  return { action: 'delete', reason: 'inactive_after_warning' };
}

function warningEmail(language) {
  const es = String(language || '').toLowerCase().startsWith('es') || !language;
  if (es) {
    return {
      subject: 'Tu cuenta de AuricRX MedCoach se eliminará en 14 días si no inicias sesión',
      text: 'Hola:\n\nTu cuenta de AuricRX MedCoach no ha iniciado sesión en 4 meses. Si no inicias sesión en los próximos 14 días, eliminaremos tu cuenta y tus datos, salvo lo que la ley nos obligue a conservar (por ejemplo, facturas).\n\nPara conservar tu cuenta y tus datos, solo inicia sesión en la app.\n\nAuricRX MedCoach',
    };
  }
  return {
    subject: 'Your AuricRX MedCoach account will be deleted in 14 days unless you sign in',
    text: 'Hello,\n\nYour AuricRX MedCoach account has not signed in for 4 months. If you do not sign in within the next 14 days, we will delete your account and its data, except what the law requires us to keep (for example, invoices).\n\nTo keep your account and data, just sign in to the app.\n\nAuricRX MedCoach',
  };
}

async function ensureSchema(sql) {
  // Safe additive migration: new nullable columns and one small state table.
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ`;
  await sql`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS inactivity_warned_at TIMESTAMPTZ`;
  await sql`CREATE TABLE IF NOT EXISTS inactive_cleanup_state (id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1), baseline_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
  // First start records the deploy baseline. Existing rows are never backfilled.
  await sql`INSERT INTO inactive_cleanup_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
}

const lastTouch = new Map();
/** Record authenticated activity, throttled. Clears any pending inactivity warning. Never throws. */
async function touchActivity(sql, uid) {
  if (!uid) return;
  const now = Date.now();
  const prev = lastTouch.get(uid);
  if (prev && now - prev < ACTIVITY_THROTTLE_MINUTES * 60 * 1000) return;
  lastTouch.set(uid, now);
  try {
    await sql`UPDATE user_profiles SET last_active_at = NOW(), inactivity_warned_at = NULL
      WHERE user_id = ${uid}
        AND (last_active_at IS NULL OR last_active_at < NOW() - INTERVAL '15 minutes' OR inactivity_warned_at IS NOT NULL)`;
  } catch (e) {
    lastTouch.delete(uid);
    console.warn('[inactive-cleanup] activity update skipped:', e?.code || e?.name || 'error');
  }
}

/**
 * Run one cleanup pass.
 * deps: { sql, getAuthUser(uid), isDoctor(uid), sendWarning(email, message) | null, deleteAccount(uid), now }
 */
async function runInactiveAccountCleanup(deps) {
  const { sql, getAuthUser, isDoctor, sendWarning, deleteAccount } = deps;
  const now = deps.now ? new Date(deps.now).getTime() : Date.now();
  const summary = { checked: 0, warned: 0, warningNotSent: 0, deleted: 0, skipped: 0, errors: 0 };
  const state = await sql`SELECT baseline_at FROM inactive_cleanup_state WHERE id = 1`;
  const baselineAt = state[0]?.baseline_at;
  if (!baselineAt) {
    console.warn('[inactive-cleanup] no baseline recorded; skipping pass');
    return { ...summary, skippedRun: 'no_baseline' };
  }
  const profiles = await sql`SELECT user_id, email, language, plan, trial_end, current_period_end, last_active_at, inactivity_warned_at, revenuecat_entitlement_id, revenuecat_billing_issue_at FROM user_profiles`;
  for (const profile of profiles) {
    summary.checked++;
    try {
      let authUser = null;
      try { authUser = await getAuthUser(profile.user_id); } catch (e) {
        if (e?.code === 'auth/user-not-found') { summary.skipped++; continue; }
        authUser = null;
      }
      let doctor = true; // fail safe: if the doctor check fails, treat as doctor and skip
      try { doctor = await isDoctor(profile.user_id); } catch (e) { doctor = true; }
      const decision = decideAccountAction({ profile, authUser, isDoctor: doctor }, { now, baselineAt });
      if (decision.action === 'skip') { summary.skipped++; continue; }

      if (decision.action === 'warn') {
        if (typeof sendWarning !== 'function' || !authUser?.email) {
          summary.warningNotSent++;
          console.log('[inactive-cleanup] warning not sent (no transactional email configured); account kept', { uid: profile.user_id });
          continue;
        }
        let sent = false;
        try {
          const result = await sendWarning(authUser.email, warningEmail(profile.language));
          sent = result === true || result?.sent === true;
        } catch (e) { sent = false; }
        if (!sent) {
          summary.warningNotSent++;
          console.log('[inactive-cleanup] warning email failed; account kept', { uid: profile.user_id });
          continue;
        }
        await sql`UPDATE user_profiles SET inactivity_warned_at = NOW() WHERE user_id = ${profile.user_id}`;
        summary.warned++;
        continue;
      }

      if (decision.action === 'delete') {
        // Re-check right before deleting so a login in the meantime protects the account.
        const fresh = await sql`SELECT user_id, email, language, plan, trial_end, current_period_end, last_active_at, inactivity_warned_at, revenuecat_entitlement_id, revenuecat_billing_issue_at FROM user_profiles WHERE user_id = ${profile.user_id}`;
        if (!fresh[0]) { summary.skipped++; continue; }
        const again = decideAccountAction({ profile: fresh[0], authUser, isDoctor: doctor }, { now, baselineAt });
        if (again.action !== 'delete' || !fresh[0].inactivity_warned_at) { summary.skipped++; continue; }
        await deleteAccount(profile.user_id);
        summary.deleted++;
        console.log('[inactive-cleanup] deleted inactive free account after warning', { uid: profile.user_id });
      }
    } catch (e) {
      summary.errors++;
      console.error('[inactive-cleanup] account failed', { uid: profile.user_id, code: e?.code || e?.name || 'error' });
    }
  }
  console.log('[inactive-cleanup] pass complete', summary);
  return summary;
}

function startInactiveAccountCleanupScheduler(deps, { intervalMs = DAY_MS, initialDelayMs = 10 * 60 * 1000 } = {}) {
  if (!isCleanupEnabled(deps.env || process.env)) {
    console.log('[inactive-cleanup] disabled by INACTIVE_ACCOUNT_CLEANUP_ENABLED');
    return null;
  }
  const run = () => runInactiveAccountCleanup(deps).catch(e => console.error('[inactive-cleanup] pass error', e?.code || e?.name || 'error'));
  const first = setTimeout(run, initialDelayMs);
  const timer = setInterval(run, intervalMs);
  if (typeof first.unref === 'function') first.unref();
  if (typeof timer.unref === 'function') timer.unref();
  console.log('[inactive-cleanup] daily scheduler started');
  return timer;
}

module.exports = {
  DAY_MS,
  INACTIVE_DAYS,
  WARNING_WAIT_DAYS,
  PROTECTED_UIDS,
  isCleanupEnabled,
  isProtectedEmail,
  decideAccountAction,
  warningEmail,
  ensureSchema,
  touchActivity,
  runInactiveAccountCleanup,
  startInactiveAccountCleanupScheduler,
};
