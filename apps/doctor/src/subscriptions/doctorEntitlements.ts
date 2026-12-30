/**
 * Doctor subscription tiers: pure mapping helpers (no native imports, unit-testable).
 *
 * Tiers today (see firestore.rules doctorIsReady / hasActiveLink and doctor-core isDoctorEntitled):
 *   free = doctorProfiles/{uid}.doctorPlan !== true  -> no patient data, no invites/links, no inbox
 *   paid = doctorProfiles/{uid}.doctorPlan === true  -> plan part of the gate (verification + MFA still required)
 *
 * One RevenueCat entitlement, "doctor_pro", maps to the paid tier. The client-side entitlement is a
 * UI hint only (e.g. "purchase received, activating"). The authoritative flag is doctorPlan, which
 * only the server (Admin SDK, via Nova's RevenueCat webhook) may write; Firestore rules forbid
 * clients from changing doctorPlan / doctorPlanSource / doctorPlanUpdatedAt.
 */

export const DOCTOR_PRO_ENTITLEMENT_ID = 'doctor_pro';

/** Subscriber attribute Nova's webhook can use to tell doctor purchases from patient purchases. */
export const DOCTOR_APP_ATTRIBUTE = { key: 'app', value: 'doctor' } as const;

export type DoctorTier = 'free' | 'paid';

type EntitlementLike = { isActive?: unknown; expirationDate?: unknown } | null | undefined;

export type CustomerInfoLike = {
  entitlements?: {
    active?: Record<string, EntitlementLike> | null;
    all?: Record<string, EntitlementLike> | null;
  } | null;
  managementURL?: string | null;
} | null | undefined;

export type DoctorProfilePlanLike = {
  doctorPlan?: unknown;
  doctorPlanSource?: unknown;
} | null | undefined;

/** True when RevenueCat reports the doctor_pro entitlement as active. Any malformed input -> false. */
export function hasActiveDoctorPro(
  info: CustomerInfoLike,
  entitlementId: string = DOCTOR_PRO_ENTITLEMENT_ID
): boolean {
  try {
    const active = info?.entitlements?.active;
    if (!active || typeof active !== 'object') return false;
    const ent = active[entitlementId];
    if (!ent || typeof ent !== 'object') return false;
    // RevenueCat only lists active entitlements under `active`; still require isActive !== false.
    return ent.isActive !== false;
  } catch {
    return false;
  }
}

/** Store-side tier hint from RevenueCat customer info. Missing / failed lookups -> free. */
export function storeTierHint(info: CustomerInfoLike): DoctorTier {
  return hasActiveDoctorPro(info) ? 'paid' : 'free';
}

/** Authoritative tier from the server-written profile flag. Anything but boolean true -> free. */
export function serverTier(profile: DoctorProfilePlanLike): DoctorTier {
  return profile?.doctorPlan === true ? 'paid' : 'free';
}

export type DoctorTierStatus = {
  /** Tier used for display. Always follows the server flag. */
  tier: DoctorTier;
  serverTier: DoctorTier;
  storeHint: DoctorTier;
  /**
   * Store says paid but the server flag is not true yet (webhook not processed, or purchase made
   * before the webhook exists). Show "activating" copy; do NOT unlock anything client-side.
   */
  pendingServerActivation: boolean;
  /** Server says paid but the store has no active entitlement (e.g. mock/admin grant, or lapsed store sub not yet synced). */
  serverPaidWithoutStore: boolean;
};

export function resolveDoctorTierStatus(
  profile: DoctorProfilePlanLike,
  info: CustomerInfoLike
): DoctorTierStatus {
  const server = serverTier(profile);
  const store = storeTierHint(info);
  return {
    tier: server,
    serverTier: server,
    storeHint: store,
    pendingServerActivation: store === 'paid' && server === 'free',
    serverPaidWithoutStore: server === 'paid' && store === 'free',
  };
}

export type PackageLike = {
  identifier?: unknown;
  packageType?: unknown;
  product?: {
    identifier?: unknown;
    title?: unknown;
    description?: unknown;
    priceString?: unknown;
    subscriptionPeriod?: unknown;
  } | null;
} | null | undefined;

export type OfferingsLike = {
  current?: { identifier?: unknown; availablePackages?: ReadonlyArray<PackageLike> | null } | null;
} | null | undefined;

export type PaywallPackage = {
  /** RevenueCat package identifier (e.g. "$rc_monthly"). */
  identifier: string;
  packageType: string;
  productId: string;
  title: string;
  description: string;
  /** Localized price from the store. Never invented by the app. */
  priceString: string;
  /** ISO 8601 period from the store (e.g. "P1M", "P1Y"), or null. */
  subscriptionPeriod: string | null;
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Packages of the current offering, in dashboard order. Packages without an identifier or without a
 * store price string are dropped (we never show a made-up price). Missing offerings -> [].
 */
export function paywallPackages(offerings: OfferingsLike): PaywallPackage[] {
  const list = offerings?.current?.availablePackages;
  if (!Array.isArray(list)) return [];
  const out: PaywallPackage[] = [];
  for (const p of list) {
    const identifier = str(p?.identifier);
    const priceString = str(p?.product?.priceString).trim();
    if (!identifier || !priceString) continue;
    out.push({
      identifier,
      packageType: str(p?.packageType),
      productId: str(p?.product?.identifier),
      title: str(p?.product?.title),
      description: str(p?.product?.description),
      priceString,
      subscriptionPeriod: typeof p?.product?.subscriptionPeriod === 'string' ? p.product.subscriptionPeriod : null,
    });
  }
  return out;
}

/** i18n key for a billing period label, or null when unknown. */
export function periodLabelKey(pkg: Pick<PaywallPackage, 'packageType' | 'subscriptionPeriod'>): string | null {
  const period = (pkg.subscriptionPeriod || '').toUpperCase();
  const type = (pkg.packageType || '').toUpperCase();
  if (period === 'P1W' || type === 'WEEKLY') return 'doctorMode.subscription.period.weekly';
  if (period === 'P1M' || type === 'MONTHLY') return 'doctorMode.subscription.period.monthly';
  if (period === 'P2M' || type === 'TWO_MONTH') return 'doctorMode.subscription.period.twoMonth';
  if (period === 'P3M' || type === 'THREE_MONTH') return 'doctorMode.subscription.period.threeMonth';
  if (period === 'P6M' || type === 'SIX_MONTH') return 'doctorMode.subscription.period.sixMonth';
  if (period === 'P1Y' || type === 'ANNUAL') return 'doctorMode.subscription.period.annual';
  if (type === 'LIFETIME') return 'doctorMode.subscription.period.lifetime';
  return null;
}

/** Store subscription-management URL: RevenueCat managementURL when present, else the store's page. */
export function manageSubscriptionUrl(
  platform: string,
  managementURL: string | null | undefined,
  androidPackage = 'com.auricrx.doctors'
): string {
  if (typeof managementURL === 'string' && /^https:\/\//.test(managementURL)) return managementURL;
  if (platform === 'android') {
    return `https://play.google.com/store/account/subscriptions?package=${encodeURIComponent(androidPackage)}`;
  }
  return 'https://apps.apple.com/account/subscriptions';
}

/** True when a purchase error means the user cancelled the store sheet (not an error to show). */
export function isPurchaseCancelled(err: unknown): boolean {
  const e = err as { userCancelled?: unknown; code?: unknown } | null | undefined;
  if (!e || typeof e !== 'object') return false;
  return e.userCancelled === true || String(e.code) === '1';
}
