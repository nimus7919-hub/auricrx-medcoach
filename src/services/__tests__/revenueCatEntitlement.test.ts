import Purchases from 'react-native-purchases';
import {
  mergeEntitlementState,
  mergeSubscriptionStatus,
  PremiumEntitlementService,
} from '../premiumEntitlementService';
import {
  __resetRevenueCatStateForTests,
  checkRevenueCatPremium,
  configureRevenueCat,
  getStoreManagementUrl,
  hasActiveRevenueCatEntitlement,
  isRevenueCatConfigured,
  REVENUECAT_APP_ATTRIBUTE,
  REVENUECAT_ENTITLEMENT_ID,
} from '../revenueCatService';
import { getSubscriptionStatus } from '../trialService';
import AsyncStorage from '@react-native-async-storage/async-storage';

jest.mock('../trialService', () => ({
  getSubscriptionStatus: jest.fn(),
}));

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { extra: {} } },
}));

describe('RevenueCat entitlement merge & service gating', () => {
  const originalAndroidKey = process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY;
  const originalIosKey = process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    __resetRevenueCatStateForTests();
    delete process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY;
    delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
  });

  afterAll(() => {
    if (originalAndroidKey !== undefined) process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY = originalAndroidKey;
    else delete process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY;
    if (originalIosKey !== undefined) process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY = originalIosKey;
    else delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
  });

  it('hides purchases and stays on free tier when SDK keys are missing', async () => {
    expect(isRevenueCatConfigured('android')).toBe(false);
    expect(isRevenueCatConfigured('ios')).toBe(false);
    expect(isRevenueCatConfigured('web')).toBe(false);

    const configured = await configureRevenueCat('firebase-uid-1');
    expect(configured).toBe(false);
    expect(Purchases.configure).not.toHaveBeenCalled();

    const state = await checkRevenueCatPremium();
    expect(state.configured).toBe(false);
    expect(state.isPremium).toBe(false);
  });

  it('configures RevenueCat with Firebase UID and sets app=patient attribute when key is present', async () => {
    process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY = 'goog_test_public_key';
    process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY = 'appl_test_public_key';

    expect(isRevenueCatConfigured('android')).toBe(true);
    expect(isRevenueCatConfigured('ios')).toBe(true);

    const ok = await configureRevenueCat('firebase-uid-42');
    expect(ok).toBe(true);
    expect(Purchases.configure).toHaveBeenCalledWith(
      expect.objectContaining({ appUserID: 'firebase-uid-42' })
    );
    expect(Purchases.setAttributes).toHaveBeenCalledWith({ app: REVENUECAT_APP_ATTRIBUTE });
  });

  it('merges entitlements: RevenueCat active premium overrides expired server status', () => {
    const ent = mergeEntitlementState({
      revenueCatPremium: true,
      serverStatus: { ok: true, plan: 'expired', status: 'expired', daysLeft: 0 },
      localTrialStart: null,
    });
    expect(ent.hasPremiumAccess).toBe(true);
    expect(ent.isPremium).toBe(true);
    expect(ent.isInTrial).toBe(false);
  });

  it('merges entitlements: server plan pro grants premium even when RevenueCat is not active', () => {
    const ent = mergeEntitlementState({
      revenueCatPremium: false,
      serverStatus: { ok: true, plan: 'pro', status: 'active', daysLeft: 25 },
      localTrialStart: null,
    });
    expect(ent.hasPremiumAccess).toBe(true);
    expect(ent.isPremium).toBe(true);
  });

  it('merges entitlements: neither RevenueCat nor server pro with expired status drops to free tier', () => {
    const ent = mergeEntitlementState({
      revenueCatPremium: false,
      serverStatus: { ok: true, plan: 'expired', status: 'expired', daysLeft: 0 },
      localTrialStart: null,
    });
    expect(ent.hasPremiumAccess).toBe(false);
    expect(ent.isPremium).toBe(false);
  });

  it('mergeSubscriptionStatus upgrades status to active pro when RevenueCat entitlement is active', () => {
    const merged = mergeSubscriptionStatus(
      { ok: true, plan: 'expired', status: 'expired', daysLeft: 0 },
      { isPremium: true, expirationDate: '2027-02-15T00:00:00Z', managementURL: 'https://play.google.com/store/account/subscriptions' }
    );
    expect(merged?.plan).toBe('pro');
    expect(merged?.status).toBe('active');
    expect(merged?.source).toBe('revenuecat');
    expect(merged?.currentPeriodEnd).toBe('2027-02-15T00:00:00Z');
  });

  it('PremiumEntitlementService.checkPremiumAccess returns premium when RevenueCat entitlement is active', async () => {
    process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY = 'goog_test_key';
    process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY = 'appl_test_key';
    (Purchases.getCustomerInfo as jest.Mock).mockResolvedValueOnce({
      entitlements: {
        active: {
          [REVENUECAT_ENTITLEMENT_ID]: { expirationDate: '2027-03-01T00:00:00Z' },
        },
      },
      managementURL: null,
    });
    (getSubscriptionStatus as jest.Mock).mockResolvedValue({ ok: true, plan: 'expired', status: 'expired' });
    (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);

    const ent = await PremiumEntitlementService.getInstance().checkPremiumAccess();
    expect(ent.isPremium).toBe(true);
    expect(ent.hasPremiumAccess).toBe(true);
  });

  it('hasActiveRevenueCatEntitlement checks only the premium entitlement', () => {
    expect(hasActiveRevenueCatEntitlement({ entitlements: { active: { premium: {} as any } } } as any)).toBe(true);
    expect(hasActiveRevenueCatEntitlement({ entitlements: { active: { doctor_pro: {} as any } } } as any)).toBe(false);
    expect(hasActiveRevenueCatEntitlement(null)).toBe(false);
  });

  it('getStoreManagementUrl returns platform store URLs or custom https managementURL', () => {
    expect(getStoreManagementUrl(null, 'android')).toContain('play.google.com/store/account/subscriptions');
    expect(getStoreManagementUrl(null, 'ios')).toBe('https://apps.apple.com/account/subscriptions');
    expect(getStoreManagementUrl('https://apps.apple.com/account/subscriptions?custom=1', 'ios')).toBe(
      'https://apps.apple.com/account/subscriptions?custom=1'
    );
  });
});
