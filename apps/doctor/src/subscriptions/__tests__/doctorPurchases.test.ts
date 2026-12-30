import {
  __setPurchasesDepsForTests,
  ensurePurchasesConfigured,
  getDoctorCustomerInfo,
  identifyDoctor,
  loadDoctorPaywallPackages,
  logOutDoctor,
  normalizeKey,
  purchaseDoctorPackage,
  restoreDoctorPurchases,
  selectPlatformKey,
  type PurchasesSdkLike,
} from '../doctorPurchases';

function fakeSdk(overrides: Partial<PurchasesSdkLike> = {}): jest.Mocked<PurchasesSdkLike> {
  return {
    configure: jest.fn(),
    logIn: jest.fn(async () => ({ customerInfo: { entitlements: { active: { doctor_pro: { isActive: true } } } } })),
    logOut: jest.fn(async () => ({})),
    setAttributes: jest.fn(async () => undefined),
    getOfferings: jest.fn(async () => ({
      current: {
        availablePackages: [
          { identifier: '$rc_monthly', packageType: 'MONTHLY', product: { identifier: 'm', priceString: 'MX$1.00' } },
        ],
      },
    })),
    getCustomerInfo: jest.fn(async () => ({ entitlements: { active: {} } })),
    purchasePackage: jest.fn(async () => ({ customerInfo: { entitlements: { active: { doctor_pro: {} } } } })),
    restorePurchases: jest.fn(async () => ({ entitlements: { active: {} } })),
    ...overrides,
  } as jest.Mocked<PurchasesSdkLike>;
}

afterEach(() => __setPurchasesDepsForTests(null));

describe('key selection', () => {
  it('rejects empty and placeholder keys', () => {
    expect(normalizeKey(undefined)).toBeNull();
    expect(normalizeKey('')).toBeNull();
    expect(normalizeKey('   ')).toBeNull();
    expect(normalizeKey('REPLACE_ME')).toBeNull();
    expect(normalizeKey('placeholder_ios')).toBeNull();
    expect(normalizeKey('<your key>')).toBeNull();
    expect(normalizeKey(' appl_abc ')).toBe('appl_abc');
  });

  it('picks the platform key', () => {
    const keys = { ios: 'appl_ios', android: 'goog_android' };
    expect(selectPlatformKey('ios', keys)).toBe('appl_ios');
    expect(selectPlatformKey('android', keys)).toBe('goog_android');
    expect(selectPlatformKey('web', keys)).toBeNull();
  });
});

describe('graceful fallback (free tier, no crash)', () => {
  it('is unavailable in the jest environment by default', async () => {
    __setPurchasesDepsForTests(null);
    expect(ensurePurchasesConfigured()).toEqual({ available: false, reason: 'test_env' });
    await expect(identifyDoctor('uid1')).resolves.toBeNull();
    await expect(logOutDoctor()).resolves.toBeUndefined();
    await expect(loadDoctorPaywallPackages()).resolves.toEqual([]);
    await expect(purchaseDoctorPackage('$rc_monthly')).resolves.toEqual({ status: 'unavailable' });
    await expect(restoreDoctorPurchases()).resolves.toEqual({ status: 'unavailable' });
  });

  it('is unavailable when the platform key is missing', async () => {
    const sdk = fakeSdk();
    __setPurchasesDepsForTests({ isTest: () => false, platform: () => 'android', keys: () => ({ ios: 'appl_x' }), loadSdk: () => sdk });
    expect(ensurePurchasesConfigured()).toEqual({ available: false, reason: 'missing_key' });
    expect(sdk.configure).not.toHaveBeenCalled();
    await expect(identifyDoctor('uid1')).resolves.toBeNull();
  });

  it('is unavailable when the native module cannot load or configure throws', async () => {
    __setPurchasesDepsForTests({ isTest: () => false, platform: () => 'ios', keys: () => ({ ios: 'appl_x' }), loadSdk: () => null });
    expect(ensurePurchasesConfigured()).toEqual({ available: false, reason: 'native_unavailable' });

    const throwing = fakeSdk({
      configure: jest.fn(() => {
        throw new Error('native boom');
      }),
    });
    __setPurchasesDepsForTests({ isTest: () => false, platform: () => 'ios', keys: () => ({ ios: 'appl_x' }), loadSdk: () => throwing });
    expect(ensurePurchasesConfigured()).toEqual({ available: false, reason: 'error' });
    await expect(identifyDoctor('uid1')).resolves.toBeNull();
  });

  it('is unavailable on web', () => {
    __setPurchasesDepsForTests({ isTest: () => false, platform: () => 'web', keys: () => ({ ios: 'a', android: 'b' }), loadSdk: () => fakeSdk() });
    expect(ensurePurchasesConfigured()).toEqual({ available: false, reason: 'unsupported_platform' });
  });
});

describe('configured flow', () => {
  it('configures with the platform key and uid, logs in with the Firebase uid, sets app=doctor', async () => {
    const sdk = fakeSdk();
    __setPurchasesDepsForTests({
      isTest: () => false,
      platform: () => 'android',
      keys: () => ({ ios: 'appl_x', android: 'goog_y' }),
      loadSdk: () => sdk,
    });
    const info = await identifyDoctor('firebase-uid-1');
    expect(sdk.configure).toHaveBeenCalledTimes(1);
    expect(sdk.configure).toHaveBeenCalledWith({ apiKey: 'goog_y', appUserID: 'firebase-uid-1' });
    expect(sdk.setAttributes).toHaveBeenCalledWith({ app: 'doctor' });
    // configured with this uid already, so customer info is fetched instead of a redundant logIn
    expect(sdk.logIn).not.toHaveBeenCalled();
    expect(sdk.getCustomerInfo).toHaveBeenCalledTimes(1);
    expect(info).toEqual({ entitlements: { active: {} } });

    // same user again: no second configure, refresh customer info
    await identifyDoctor('firebase-uid-1');
    expect(sdk.configure).toHaveBeenCalledTimes(1);
    expect(sdk.getCustomerInfo).toHaveBeenCalled();

    // different user: logIn with the new uid
    await identifyDoctor('firebase-uid-2');
    expect(sdk.logIn).toHaveBeenCalledWith('firebase-uid-2');
  });

  it('logs out and forgets the uid; SDK errors never throw', async () => {
    const sdk = fakeSdk({
      logOut: jest.fn(async () => {
        throw new Error('anonymous');
      }),
    });
    __setPurchasesDepsForTests({ isTest: () => false, platform: () => 'ios', keys: () => ({ ios: 'appl_x' }), loadSdk: () => sdk });
    await identifyDoctor('u1');
    await expect(logOutDoctor()).resolves.toBeUndefined();
    expect(sdk.logOut).toHaveBeenCalled();
    await expect(getDoctorCustomerInfo()).resolves.toBeNull();
  });

  it('loads packages, purchases, handles cancel and failure, restores', async () => {
    const sdk = fakeSdk();
    __setPurchasesDepsForTests({ isTest: () => false, platform: () => 'ios', keys: () => ({ ios: 'appl_x' }), loadSdk: () => sdk });
    await identifyDoctor('u1');
    const pkgs = await loadDoctorPaywallPackages();
    expect(pkgs.map((p) => p.identifier)).toEqual(['$rc_monthly']);

    const bought = await purchaseDoctorPackage('$rc_monthly');
    expect(bought.status).toBe('purchased');
    expect(sdk.purchasePackage).toHaveBeenCalledWith(expect.objectContaining({ identifier: '$rc_monthly' }));
    await expect(purchaseDoctorPackage('unknown')).resolves.toEqual({ status: 'failed' });

    sdk.purchasePackage.mockRejectedValueOnce({ userCancelled: true });
    await expect(purchaseDoctorPackage('$rc_monthly')).resolves.toEqual({ status: 'cancelled' });
    sdk.purchasePackage.mockRejectedValueOnce({ code: '2' });
    await expect(purchaseDoctorPackage('$rc_monthly')).resolves.toEqual({ status: 'failed' });

    await expect(restoreDoctorPurchases()).resolves.toMatchObject({ status: 'restored' });
    sdk.restorePurchases.mockRejectedValueOnce(new Error('network'));
    await expect(restoreDoctorPurchases()).resolves.toEqual({ status: 'failed' });

    sdk.getOfferings.mockRejectedValueOnce(new Error('offline'));
    await expect(loadDoctorPaywallPackages()).resolves.toEqual([]);
  });
});
