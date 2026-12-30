import PremiumEntitlementService from '../premiumEntitlementService';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSubscriptionStatus } from '../trialService';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(),
  setItem: jest.fn(),
  removeItem: jest.fn(),
}));
jest.mock('../deviceIdService', () => ({ __esModule: true, default: { getInstance: () => ({ getDeviceHash: jest.fn() }) } }));
jest.mock('../playIntegrityService', () => ({ __esModule: true, default: { getInstance: () => ({ isAvailable: jest.fn().mockReturnValue(false) }) } }));
jest.mock('../renewalReminderService', () => ({ __esModule: true, default: { getInstance: () => ({}) } }));
jest.mock('../trialService', () => ({ getSubscriptionStatus: jest.fn() }));

describe('premium gating for expired accounts (free tier)', () => {
  const service = PremiumEntitlementService.getInstance();
  beforeEach(() => jest.clearAllMocks());

  it('gates premium when the server reports the subscription expired', async () => {
    (getSubscriptionStatus as jest.Mock).mockResolvedValue({ ok: true, plan: 'expired', status: 'expired', daysLeft: 0 });
    (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);
    const ent = await service.checkPremiumAccess();
    expect(ent.hasPremiumAccess).toBe(false);
    expect(ent.isPremium).toBe(false);
  });

  it('gates premium for an expired account even if a local premium flag exists', async () => {
    (getSubscriptionStatus as jest.Mock).mockResolvedValue({ ok: true, plan: 'expired', status: 'expired', daysLeft: 0 });
    (AsyncStorage.getItem as jest.Mock).mockResolvedValue(JSON.stringify({ isPremium: true }));
    const ent = await service.checkPremiumAccess();
    expect(ent.hasPremiumAccess).toBe(false);
  });

  it('keeps the previous behavior when the status check fails (network error)', async () => {
    (getSubscriptionStatus as jest.Mock).mockResolvedValue({ ok: false, softFail: true, reason: 'no_connection' });
    const recent = new Date();
    recent.setDate(recent.getDate() - 2);
    (AsyncStorage.getItem as jest.Mock).mockResolvedValue(recent.toISOString());
    const ent = await service.checkPremiumAccess();
    expect(ent.hasPremiumAccess).toBe(true);
  });
});
