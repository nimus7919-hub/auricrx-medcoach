import {
  DOCTOR_PRO_ENTITLEMENT_ID,
  hasActiveDoctorPro,
  isPurchaseCancelled,
  manageSubscriptionUrl,
  paywallPackages,
  periodLabelKey,
  resolveDoctorTierStatus,
  serverTier,
  storeTierHint,
} from '../doctorEntitlements';

const active = (id = DOCTOR_PRO_ENTITLEMENT_ID, isActive: unknown = true) => ({
  entitlements: { active: { [id]: { isActive } }, all: { [id]: { isActive } } },
});

describe('doctor entitlement mapping', () => {
  it('uses the doctor_pro entitlement id', () => {
    expect(DOCTOR_PRO_ENTITLEMENT_ID).toBe('doctor_pro');
  });

  it('maps an active doctor_pro entitlement to paid', () => {
    expect(hasActiveDoctorPro(active())).toBe(true);
    expect(storeTierHint(active())).toBe('paid');
  });

  it('maps missing, empty or other entitlements to free', () => {
    expect(storeTierHint(null)).toBe('free');
    expect(storeTierHint(undefined)).toBe('free');
    expect(storeTierHint({})).toBe('free');
    expect(storeTierHint({ entitlements: null })).toBe('free');
    expect(storeTierHint({ entitlements: { active: {} } })).toBe('free');
    expect(storeTierHint(active('patient_pro'))).toBe('free');
    expect(storeTierHint(active(DOCTOR_PRO_ENTITLEMENT_ID, false))).toBe('free');
    // expired entitlement only present under `all`
    expect(storeTierHint({ entitlements: { active: {}, all: { doctor_pro: { isActive: false } } } })).toBe('free');
  });

  it('never throws on malformed customer info', () => {
    const weird = [
      { entitlements: { active: 'x' } },
      { entitlements: { active: { doctor_pro: 'yes' } } },
      { entitlements: 'bad' },
      42,
      'str',
    ] as unknown[];
    for (const w of weird) expect(storeTierHint(w as never)).toBe('free');
  });

  it('server tier follows doctorPlan === true only', () => {
    expect(serverTier({ doctorPlan: true })).toBe('paid');
    expect(serverTier({ doctorPlan: false })).toBe('free');
    expect(serverTier({})).toBe('free');
    expect(serverTier(null)).toBe('free');
    expect(serverTier({ doctorPlan: 'true' })).toBe('free');
    expect(serverTier({ doctorPlan: 1 })).toBe('free');
  });

  it('display tier always follows the server flag; store is only a hint', () => {
    const s1 = resolveDoctorTierStatus({ doctorPlan: false }, active());
    expect(s1).toEqual({
      tier: 'free',
      serverTier: 'free',
      storeHint: 'paid',
      pendingServerActivation: true,
      serverPaidWithoutStore: false,
    });
    const s2 = resolveDoctorTierStatus({ doctorPlan: true }, null);
    expect(s2.tier).toBe('paid');
    expect(s2.serverPaidWithoutStore).toBe(true);
    const s3 = resolveDoctorTierStatus({ doctorPlan: true }, active());
    expect(s3.tier).toBe('paid');
    expect(s3.pendingServerActivation).toBe(false);
    const s4 = resolveDoctorTierStatus(null, null);
    expect(s4.tier).toBe('free');
  });
});

describe('paywall packages from offerings', () => {
  const offerings = {
    current: {
      identifier: 'default',
      availablePackages: [
        {
          identifier: '$rc_monthly',
          packageType: 'MONTHLY',
          product: { identifier: 'doctor_pro_monthly', title: 'Monthly', description: 'd', priceString: 'MX$199.00', subscriptionPeriod: 'P1M' },
        },
        {
          identifier: '$rc_annual',
          packageType: 'ANNUAL',
          product: { identifier: 'doctor_pro_annual', title: 'Annual', priceString: 'MX$1,999.00', subscriptionPeriod: 'P1Y' },
        },
        // no price from the store -> dropped, never invent a price
        { identifier: '$rc_weekly', packageType: 'WEEKLY', product: { identifier: 'w', priceString: '' } },
        { packageType: 'MONTHLY', product: { priceString: 'x' } },
      ],
    },
  };

  it('keeps store order and store price strings', () => {
    const pkgs = paywallPackages(offerings);
    expect(pkgs.map((p) => p.identifier)).toEqual(['$rc_monthly', '$rc_annual']);
    expect(pkgs[0].priceString).toBe('MX$199.00');
    expect(pkgs[1].productId).toBe('doctor_pro_annual');
  });

  it('returns [] when offerings are missing or malformed', () => {
    expect(paywallPackages(null)).toEqual([]);
    expect(paywallPackages({})).toEqual([]);
    expect(paywallPackages({ current: null })).toEqual([]);
    expect(paywallPackages({ current: { availablePackages: null } })).toEqual([]);
  });

  it('maps periods to i18n label keys', () => {
    expect(periodLabelKey({ packageType: 'MONTHLY', subscriptionPeriod: 'P1M' })).toBe('doctorMode.subscription.period.monthly');
    expect(periodLabelKey({ packageType: 'CUSTOM', subscriptionPeriod: 'P1Y' })).toBe('doctorMode.subscription.period.annual');
    expect(periodLabelKey({ packageType: 'ANNUAL', subscriptionPeriod: null })).toBe('doctorMode.subscription.period.annual');
    expect(periodLabelKey({ packageType: 'CUSTOM', subscriptionPeriod: null })).toBeNull();
  });
});

describe('manage subscription url and cancellation', () => {
  it('prefers RevenueCat managementURL, else store page', () => {
    expect(manageSubscriptionUrl('ios', 'https://apps.apple.com/account/subscriptions?x=1')).toBe(
      'https://apps.apple.com/account/subscriptions?x=1'
    );
    expect(manageSubscriptionUrl('ios', null)).toBe('https://apps.apple.com/account/subscriptions');
    expect(manageSubscriptionUrl('android', undefined)).toBe(
      'https://play.google.com/store/account/subscriptions?package=com.auricrx.doctors'
    );
    expect(manageSubscriptionUrl('android', 'http://insecure')).toContain('play.google.com');
  });

  it('detects user cancellation', () => {
    expect(isPurchaseCancelled({ userCancelled: true })).toBe(true);
    expect(isPurchaseCancelled({ code: '1' })).toBe(true);
    expect(isPurchaseCancelled({ code: 1 })).toBe(true);
    expect(isPurchaseCancelled({ code: '2' })).toBe(false);
    expect(isPurchaseCancelled(null)).toBe(false);
  });
});
