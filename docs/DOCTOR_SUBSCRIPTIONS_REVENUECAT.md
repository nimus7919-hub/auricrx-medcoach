# Doctor app subscriptions (RevenueCat on Google Play Billing + Apple IAP)

Scope: `apps/doctor` (AuricRX for Doctors / AuricRX Médicos, `com.auricrx.doctors`).
The server webhook (`POST /api/revenuecat/webhook`) is owned by Nova and is not changed here.

## Tiers today

The doctor app has one plan flag, `doctorProfiles/{uid}.doctorPlan` (boolean), in the named
Firestore database `auricrxmedcoach`.

| Tier | Condition | What the doctor can do |
| --- | --- | --- |
| Free | `doctorPlan` missing or not `true` | Sign in, MFA, edit profile, submit professional verification |
| Paid ("doctor plan") | `doctorPlan == true` | Everything free allows, plus the plan-gated features below |

Plan-gated today (unchanged by this PR):

- Firestore rules: `doctorIsReady()` requires `doctorProfile().doctorPlan == true` (plus MFA and
  `verificationStatus == 'verified'`). `hasActiveLink()` / `hasActiveConsent()` build on it, so
  patient links, bitácora, shared meds, shared documents, messages and agenda reads are plan-gated.
- Client: `isDoctorEntitled(profile)` (doctor-core) gates patients, invites, links, digest, inbox.
- Server: `doctor-alerts.js` skips doctors without `doctorPlan`.

There is no doctor trial and no doctor Stripe checkout. The only writer of `doctorPlan` besides a
future webhook is the dev-only `POST /api/doctor/plan/mock-grant` (needs `DOCTOR_MOCK_GRANTS=true`,
writes `doctorPlanSource: 'mock'`). Firestore rules stop clients from changing `doctorPlan`,
`doctorPlanSource` or `doctorPlanUpdatedAt`.

## Mapping

- One RevenueCat entitlement: **`doctor_pro`**. Active `doctor_pro` = paid tier.
- The client entitlement is a **UI hint only**. The subscription screen shows the plan from the
  server flag `doctorPlan`. If the store says paid but `doctorPlan` is not `true`, the screen says
  the plan is activating; nothing is unlocked on the client.
- Free vs paid is not changed by the store SDK: gating keeps using `doctorPlan`.

## App behaviour

- `Purchases.configure` with `EXPO_PUBLIC_RC_DOCTOR_IOS_KEY` (iOS) or
  `EXPO_PUBLIC_RC_DOCTOR_ANDROID_KEY` (Android).
- After Firebase auth (auth state has a user): `Purchases.logIn(<Firebase uid>)`, so the RevenueCat
  `app_user_id` is the Firebase uid. Then `Purchases.setAttributes({ app: 'doctor' })`.
- On sign-out: `Purchases.logOut()`.
- Missing key, placeholder key, jest, web, Expo Go or a missing native module: RevenueCat is
  skipped, the screen says subscriptions are unavailable, no crash, store hint = free.
- Home screen: the dev mock plan toggle is now shown only in development builds (`__DEV__`).
  Release builds show a "Subscription" button instead.

Library: `react-native-purchases` 10.16.2 (last major line that supports React Native 0.79;
v11+ requires RN >= 0.80). It has no Expo config plugin; it is autolinked by React Native
autolinking. It needs a native build (EAS/dev build), not Expo Go.

## Contract for Nova's webhook (doctors)

For events whose app is `doctor` (subscriber attribute `app=doctor`, and/or the doctor RevenueCat
app ids), keyed by `event.app_user_id` = Firebase uid:

1. Target document: `doctorProfiles/{app_user_id}` in database `auricrxmedcoach`.
2. Entitlement `doctor_pro` becomes active (INITIAL_PURCHASE, RENEWAL, UNCANCELLATION,
   PRODUCT_CHANGE, NON_RENEWING_PURCHASE if used, TRANSFER target):
   - `doctorPlan: true`
   - `doctorPlanSource: 'iap'`
   - `doctorPlanUpdatedAt: <ISO 8601 string>`
3. Entitlement `doctor_pro` ends (EXPIRATION; CANCELLATION alone does not end access until the
   period ends; BILLING_ISSUE only after the grace period ends):
   - `doctorPlan: false`, `doctorPlanSource: 'iap'`, `doctorPlanUpdatedAt: <ISO 8601 string>`
   - Only clear the plan if the current `doctorPlanSource` is `'iap'`, so an admin/manual grant is
     not wiped by an unrelated store event. (Decision for Freddy/Nova.)
4. Never touch `verificationStatus`, MFA or link/consent documents. Verification stays a separate
   requirement.
5. Ignore anonymous RevenueCat ids (`$RCAnonymousID:...`) and unknown uids; do not create profiles.
6. Use the Admin SDK (rules block client writes to these fields). Make it idempotent on `event.id`.
7. Optional: on TRANSFER, clear the plan on `transferred_from` uids and set it on `transferred_to`.

Suggested extra fields (optional, not read by rules today): `doctorPlanExpiresAt`,
`doctorPlanStore` (`APP_STORE` / `PLAY_STORE`), `doctorPlanProductId`.

## Store / RevenueCat setup checklist (Freddy)

- RevenueCat: a doctor project (or doctor apps inside the shared project) with an iOS app
  (bundle `com.auricrx.doctors`) and an Android app (package `com.auricrx.doctors`).
- Entitlement: `doctor_pro`. Offering: `default` (current) with the packages below.
- App Store Connect: auto-renewable subscription group "Doctor plan" with products, e.g.
  `doctor_pro_monthly` and `doctor_pro_annual` (ids are proposals; prices are Freddy's call).
- Play Console: subscription `doctor_pro` with base plans, e.g. `monthly` and `annual`
  (RevenueCat product ids look like `doctor_pro:monthly`).
- EAS env vars for preview/production: `EXPO_PUBLIC_RC_DOCTOR_IOS_KEY`,
  `EXPO_PUBLIC_RC_DOCTOR_ANDROID_KEY` (public SDK keys).
- RevenueCat webhook pointed at Nova's endpoint, with doctor events included.

## Review notes

- Apple 3.1.1: digital features unlocked in the app must use IAP. The doctor app has no other
  checkout today, so there is no conflict, but do not add a Stripe/web checkout link for doctors
  inside the iOS app.
- Apple 3.1.3(c) Enterprise Services: only applies if the doctor plan were sold only to
  organizations outside the app. If doctors buy individually in the app, IAP is required.
- Apple 3.1.2: the paywall shows price, period, auto-renew terms, a privacy link
  (`/privacy-notice/{es|en}` on the Render server) and Apple's standard EULA link. There is no
  hosted custom terms page today.
- Google Play: subscriptions sold in the app must use Play Billing; same as above.
- The dev mock grant must stay disabled in production (`DOCTOR_MOCK_GRANTS` unset).
