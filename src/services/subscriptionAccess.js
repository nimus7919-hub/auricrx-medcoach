// src/services/subscriptionAccess.js
// Decides what happens after sign-in and on app start based on the subscription status.
//
// Rule: subscription status never decides whether the user stays signed in.
// An expired trial/subscription (or a missing one) lands in the FREE tier, where the
// premium features stay gated by the premium entitlement checks. Only a confirmed
// invalid Firebase session (handled separately) may ask the user to sign in again.

/**
 * True when the server reports the trial/subscription as expired.
 * Accepts the /api/me/subscription payload ({ ok, plan, status, daysLeft }).
 */
export function isSubscriptionExpired(status) {
  if (!status || status.ok !== true) return false;
  return status.status === 'expired' || status.plan === 'expired';
}

/**
 * After a successful sign-in the user always enters the app.
 * Expired accounts continue in the free tier instead of being held on the login screen.
 */
export function resolvePostLoginDestination(status) {
  return {
    enterApp: true,
    tier: isSubscriptionExpired(status) ? 'free' : 'current',
    showResubscribeOnLogin: false,
  };
}

/**
 * Subscription status must never sign the user out (expired, missing, network error,
 * server error). Always false; kept explicit so the rule is testable.
 */
export function shouldSignOutForSubscription(_status) {
  return false;
}
