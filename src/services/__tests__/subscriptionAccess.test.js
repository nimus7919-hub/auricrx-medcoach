const fs = require('fs');
const path = require('path');
const {
  isSubscriptionExpired,
  resolvePostLoginDestination,
  shouldSignOutForSubscription,
} = require('../subscriptionAccess');

const expiredTrial = { ok: true, plan: 'expired', status: 'expired', daysLeft: 0 };
const expiredByPlan = { ok: true, plan: 'expired', status: 'unknown', daysLeft: 0 };
const activeTrial = { ok: true, plan: 'trial', status: 'active', daysLeft: 5 };
const activePro = { ok: true, plan: 'pro', status: 'active', daysLeft: 20 };

describe('subscription access after sign-in', () => {
  it('treats an expired trial or subscription as expired', () => {
    expect(isSubscriptionExpired(expiredTrial)).toBe(true);
    expect(isSubscriptionExpired(expiredByPlan)).toBe(true);
  });

  it('does not treat active, missing, or failed status as expired', () => {
    expect(isSubscriptionExpired(activeTrial)).toBe(false);
    expect(isSubscriptionExpired(activePro)).toBe(false);
    expect(isSubscriptionExpired(null)).toBe(false);
    expect(isSubscriptionExpired({ ok: false, softFail: true, reason: 'no_connection' })).toBe(false);
  });

  it('lets an expired account into the app on the free tier instead of holding it on login', () => {
    expect(resolvePostLoginDestination(expiredTrial)).toEqual({
      enterApp: true,
      tier: 'free',
      showResubscribeOnLogin: false,
    });
  });

  it('lets active and unknown statuses into the app', () => {
    expect(resolvePostLoginDestination(activeTrial).enterApp).toBe(true);
    expect(resolvePostLoginDestination(null).enterApp).toBe(true);
    expect(resolvePostLoginDestination({ ok: false, softFail: true }).enterApp).toBe(true);
  });

  it('never signs the user out because of subscription status or a network error', () => {
    for (const status of [expiredTrial, expiredByPlan, activeTrial, null, undefined, { ok: false, softFail: true, reason: 'no_connection' }, { ok: false, sessionExpired: true }]) {
      expect(shouldSignOutForSubscription(status)).toBe(false);
    }
  });
});

describe('AppController wiring', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../providers/AppController.js'), 'utf8');

  it('no longer keeps an expired account on the login screen', () => {
    expect(source).not.toContain('keeping auth screen open for resubscribe');
    expect(source).not.toContain('setShowResubscribeButton(true)');
  });

  it('does not sign the user out when the expired notice is dismissed', () => {
    const start = source.indexOf('const handleSubscriptionExpiredDismiss');
    const block = source.slice(start, source.indexOf('};', start));
    expect(start).toBeGreaterThan(-1);
    expect(block).not.toContain('handleSignOut');
  });
});
