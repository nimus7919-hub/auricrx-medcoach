import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSubscriptionStatus } from './trialService';
import { checkRevenueCatPremium, RevenueCatPremiumState } from './revenueCatService';
import { PREMIUM_TRIAL_DAYS, isPremiumFeature } from '../config/premiumFeatures';
import DeviceIdService from './deviceIdService';
import PlayIntegrityService from './playIntegrityService';
import RenewalReminderService from './renewalReminderService';
import { API_BASE } from '../config/api';
import uiI18n from '../i18n';

const STORAGE_KEYS = {
  PREMIUM_TRIAL_START: 'premium:trial:start',
  PREMIUM_STATUS: 'premium:status',
  DEVICE_HASH: 'premium:device:hash', // Stored hash for reference only
};

export interface PremiumEntitlement {
  hasPremiumAccess: boolean;
  isInTrial: boolean;
  trialDaysRemaining: number;
  trialStartDate?: string;
  isPremium: boolean;
}

export interface ServerSubscriptionStatus {
  ok?: boolean;
  plan?: string;
  status?: string;
  active?: boolean;
  isPremium?: boolean;
  daysLeft?: number;
  currentPeriodEnd?: string | null;
  subscription?: { active?: boolean };
}

/**
 * Pure entitlement merge:
 * Premium is active if EITHER the RevenueCat "premium" entitlement is active
 * OR the server subscription status reports an active pro/premium plan.
 * Otherwise, an explicit server expired status drops the user to the free tier;
 * if neither is authoritative, falls back to local trial state.
 */
export function mergeEntitlementState(input: {
  revenueCatPremium: boolean;
  serverStatus: ServerSubscriptionStatus | null | undefined;
  localTrialStart?: string | null;
  now?: Date;
}): PremiumEntitlement {
  const { revenueCatPremium, serverStatus, localTrialStart, now = new Date() } = input;

  if (revenueCatPremium) {
    return {
      hasPremiumAccess: true,
      isInTrial: false,
      trialDaysRemaining: 0,
      isPremium: true,
    };
  }

  const serverIsPro =
    (serverStatus?.plan === 'pro' && serverStatus?.status !== 'expired') ||
    Boolean(serverStatus?.active || serverStatus?.isPremium || serverStatus?.subscription?.active);

  if (serverIsPro) {
    return {
      hasPremiumAccess: true,
      isInTrial: false,
      trialDaysRemaining: 0,
      isPremium: true,
    };
  }

  if (serverStatus?.ok && (serverStatus.status === 'expired' || serverStatus.plan === 'expired')) {
    return {
      hasPremiumAccess: false,
      isInTrial: false,
      trialDaysRemaining: 0,
      isPremium: false,
    };
  }

  if (!localTrialStart) {
    return {
      hasPremiumAccess: true,
      isInTrial: false,
      trialDaysRemaining: PREMIUM_TRIAL_DAYS,
      isPremium: false,
    };
  }

  const trialStart = new Date(localTrialStart);
  const daysSinceStart = Math.floor((now.getTime() - trialStart.getTime()) / (1000 * 60 * 60 * 24));
  const daysRemaining = Math.max(0, PREMIUM_TRIAL_DAYS - daysSinceStart);

  return {
    hasPremiumAccess: daysRemaining > 0,
    isInTrial: daysRemaining > 0,
    trialDaysRemaining: daysRemaining,
    trialStartDate: localTrialStart,
    isPremium: false,
  };
}

/**
 * Merge server /api/me/subscription status with live RevenueCat entitlement state
 * so store purchases unlock Pro immediately without waiting for webhook latency.
 */
export function mergeSubscriptionStatus<T extends ServerSubscriptionStatus>(
  serverStatus: T | null | undefined,
  rcState: Pick<RevenueCatPremiumState, 'isPremium' | 'expirationDate' | 'managementURL'> | null | undefined
): (T & { source?: string; managementURL?: string | null }) | null {
  if (rcState?.isPremium) {
    return {
      ...(serverStatus || ({} as T)),
      ok: true,
      plan: 'pro',
      status: 'active',
      active: true,
      isPremium: true,
      currentPeriodEnd: rcState.expirationDate ?? serverStatus?.currentPeriodEnd ?? null,
      managementURL: rcState.managementURL ?? null,
      source: 'revenuecat',
    };
  }
  return serverStatus ? { ...serverStatus } : null;
}

class PremiumEntitlementService {
  private static instance: PremiumEntitlementService;

  static getInstance() {
    if (!this.instance) {
      this.instance = new PremiumEntitlementService();
    }
    return this.instance;
  }

  async checkPremiumAccess(): Promise<PremiumEntitlement> {
    try {
      let revenueCatPremium = false;
      try {
        const rcState = await checkRevenueCatPremium();
        revenueCatPremium = rcState.isPremium;
      } catch {
        revenueCatPremium = false;
      }

      if (revenueCatPremium) {
        return mergeEntitlementState({ revenueCatPremium: true, serverStatus: null });
      }

      let subStatus: ServerSubscriptionStatus | null = null;
      try {
        subStatus = (await getSubscriptionStatus()) as ServerSubscriptionStatus | null;
      } catch {
        console.log('Could not check backend subscription, checking local trial');
      }

      const trialStartStr = await AsyncStorage.getItem(STORAGE_KEYS.PREMIUM_TRIAL_START);
      return mergeEntitlementState({
        revenueCatPremium,
        serverStatus: subStatus,
        localTrialStart: trialStartStr,
      });
    } catch (error) {
      console.error('Error checking premium access:', error);
      return {
        hasPremiumAccess: true,
        isInTrial: false,
        trialDaysRemaining: 0,
        isPremium: false,
      };
    }
  }

  /**
   * Start the premium trial with anti-abuse enforcement.
   * 
   * ANTI-ABUSE MEASURES:
   * 1. Generates hashed device identifier (salted SHA-256)
   * 2. Verifies with Play Integrity API (Android)
   * 3. Checks with backend: one trial per device
   * 4. Backend enforces: device hash that started trial cannot start another
   * 
   * PRIVACY:
   * - Only the hashed device ID is sent to server
   * - Original device ID never leaves the device
   * 
   * GRACEFUL DEGRADATION:
   * - If network fails, allows trial start locally but logs for backend sync
   * - If device ID unavailable, allows trial (edge case for emulators/test devices)
   * 
   * @param userId - User account ID (required for backend check)
   * @returns Success status and error message if failed
   */
  async startPremiumTrial(userId?: string): Promise<{ success: boolean; error?: string }> {
    const existing = await AsyncStorage.getItem(STORAGE_KEYS.PREMIUM_TRIAL_START);
    if (existing) {
      return { success: true }; // Trial already started
    }

    try {
      // Get hashed device identifier
      const deviceIdService = DeviceIdService.getInstance();
      const deviceHash = await deviceIdService.getDeviceHash();
      
      if (!deviceHash) {
        console.warn('Device hash unavailable - allowing trial start (edge case)');
        // Edge case: device ID unavailable (emulator, test device)
        // Allow trial but without device enforcement
        await AsyncStorage.setItem(STORAGE_KEYS.PREMIUM_TRIAL_START, new Date().toISOString());
        return { success: true };
      }

      // Play Integrity API verification (Android only)
      const playIntegrityService = PlayIntegrityService.getInstance();
      if (playIntegrityService.isAvailable()) {
        const integrityResult = await playIntegrityService.requestIntegrityToken(
          deviceHash,
          userId || 'unknown'
        );
        
        if (!integrityResult.success && !integrityResult.requiresRetry) {
          console.error('Play Integrity check failed');
          // Continue anyway - backend device-hash check is the primary enforcement
        }
      }

      // Check with backend: one trial per device
      const backendCheck = await this.checkTrialEligibilityWithBackend(deviceHash, userId);
      
      if (!backendCheck.eligible) {
        // Keep server reason in logs only — never show raw backend text to users.
        console.warn('Trial not eligible:', backendCheck.reason);
        return {
          success: false,
          error: uiI18n.t('errors.generic'),
        };
      }

      // Start trial locally
      const trialStartDate = new Date();
      await AsyncStorage.setItem(STORAGE_KEYS.PREMIUM_TRIAL_START, trialStartDate.toISOString());
      await AsyncStorage.setItem(STORAGE_KEYS.DEVICE_HASH, deviceHash);
      
      // F10: Schedule renewal reminder (5+ days before trial ends)
      const renewalDate = new Date(trialStartDate);
      renewalDate.setDate(renewalDate.getDate() + PREMIUM_TRIAL_DAYS);
      
      const reminderService = RenewalReminderService.getInstance();
      await reminderService.scheduleRenewalReminder(
        renewalDate,
        true, // isTrialEnding
        'MXN $79.00',
        'Google Play' // TODO: Detect actual store
      );
      
      // Report trial start to backend (fire and forget - logged for audit)
      this.reportTrialStartToBackend(deviceHash, userId).catch(err => 
        console.error('Failed to report trial start:', err)
      );

      return { success: true };
    } catch (error: any) {
      // Fail closed: never grant a trial locally when the server check cannot run.
      console.warn('Trial not started: server check failed', error?.name || 'Error');
      return {
        success: false,
        error: uiI18n.t('errors.generic'),
      };
    }
  }

  /**
   * Check trial eligibility with backend.
   * 
   * SERVER TODO:
   * - Endpoint: POST /api/premium/check-trial-eligibility
   * - Check if deviceHash has already started a trial
   * - Check if deviceHash is tied to a different account
   * - Return { eligible: boolean, reason?: string }
   * 
   * @param deviceHash - Hashed device identifier
   * @param userId - User account ID
   * @returns Eligibility result
   */
  private async checkTrialEligibilityWithBackend(
    deviceHash: string,
    userId?: string
  ): Promise<{ eligible: boolean; reason?: string }> {
    try {
      // TODO: Replace with actual backend endpoint when ready
      const response = await fetch(`${API_BASE}/premium/check-trial-eligibility`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceHash, userId }),
      });

      if (!response.ok) {
        throw new Error(`Backend check failed: ${response.status}`);
      }

      const result = await response.json();
      return { eligible: result?.eligible === true, reason: result?.reason };
    } catch (error) {
      // Fail closed: if the server check is unavailable (no route, network error) the user is not eligible.
      return { eligible: false, reason: 'Backend check unavailable' };
    }
  }

  /**
   * Report trial start to backend for audit and enforcement.
   * 
   * SERVER TODO:
   * - Endpoint: POST /api/premium/trial-started
   * - Store deviceHash tied to userId and timestamp
   * - Enforce: same deviceHash cannot start another trial
   * - Log for abuse detection
   * 
   * @param deviceHash - Hashed device identifier
   * @param userId - User account ID
   */
  private async reportTrialStartToBackend(
    deviceHash: string,
    userId?: string
  ): Promise<void> {
    try {
      // TODO: Replace with actual backend endpoint when ready
      await fetch(`${API_BASE}/premium/trial-started`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceHash,
          userId,
          timestamp: new Date().toISOString(),
          platform: require('react-native').Platform.OS,
        }),
      });
    } catch (error) {
      console.error('Failed to report trial start to backend:', error);
      // Non-critical - trial already started locally
    }
  }

  // TODO: Wire to Google Play Billing / App Store purchases
  // When implementing real billing:
  // 1. Add react-native-purchases or expo-in-app-purchases
  // 2. Create subscription products in Google Play Console / App Store Connect
  // 3. Implement purchase flow that calls this method after successful purchase
  // 4. Store receipt validation on backend
  // 5. Sync premium status with backend via API
  async grantPremiumAccess(): Promise<void> {
    await AsyncStorage.setItem(STORAGE_KEYS.PREMIUM_STATUS, JSON.stringify({
      isPremium: true,
      grantedAt: new Date().toISOString(),
      method: 'manual', // Will be 'google_play' or 'app_store' when wired
    }));
  }

  async isPremiumUser(): Promise<boolean> {
    try {
      const rcState = await checkRevenueCatPremium();
      if (rcState.isPremium) return true;
    } catch {
      // Fall through to backend check
    }

    try {
      const subStatus = (await getSubscriptionStatus()) as ServerSubscriptionStatus | null;
      if (
        (subStatus?.plan === 'pro' && subStatus?.status !== 'expired') ||
        subStatus?.active ||
        subStatus?.isPremium ||
        subStatus?.subscription?.active
      ) {
        return true;
      }
    } catch {
      // Fall through to check local status
    }

    const premiumStatus = await AsyncStorage.getItem(STORAGE_KEYS.PREMIUM_STATUS);
    if (premiumStatus) {
      const parsed = JSON.parse(premiumStatus);
      return parsed.isPremium === true;
    }
    return false;
  }

  /** Map UI/feature aliases used by screens and tests onto PREMIUM_FEATURES keys. */
  requiresPremium(feature: string): boolean {
    const featureMap: Record<string, keyof typeof import('../config/premiumFeatures').PREMIUM_FEATURES> = {
      familyCircle: 'FAMILY_CIRCLE_UNLIMITED_MEMBERS',
      familyDocuments: 'FAMILY_DOCUMENTS',
      pharmacySearch: 'PHARMACY_SEARCH',
      pharmacy: 'PHARMACY_SEARCH',
      labSearch: 'LAB_SEARCH',
      lab: 'LAB_SEARCH',
      aiChat: 'AI_HEALTH_ASSISTANT',
      cloudBackup: 'DOCUMENT_CLOUD_BACKUP',
    };
    const key = featureMap[feature];
    return key ? isPremiumFeature(key) : false;
  }
}

export { PremiumEntitlementService };
export default PremiumEntitlementService;
