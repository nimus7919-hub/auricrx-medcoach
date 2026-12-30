import { Linking, Platform } from 'react-native';
import Constants from 'expo-constants';
import Purchases, {
  CustomerInfo,
  PurchasesPackage,
  PACKAGE_TYPE,
} from 'react-native-purchases';

export const REVENUECAT_ENTITLEMENT_ID = 'premium';
export const REVENUECAT_APP_ATTRIBUTE = 'patient';

/**
 * Placeholder store product identifiers for Play Console & App Store Connect.
 * Prices are always read from the store offering at runtime — never hardcoded.
 */
export const REVENUECAT_PRODUCT_IDS = {
  monthly: 'auricrx_premium_monthly',
  annual: 'auricrx_premium_annual',
} as const;

export const STORE_SUBSCRIPTION_URLS = {
  android: 'https://play.google.com/store/account/subscriptions?package=com.auricrx.medcoach',
  ios: 'https://apps.apple.com/account/subscriptions',
} as const;

export interface RevenueCatPremiumState {
  configured: boolean;
  isPremium: boolean;
  managementURL: string | null;
  expirationDate: string | null;
}

export interface RevenueCatOfferingsResult {
  configured: boolean;
  monthly: PurchasesPackage | null;
  annual: PurchasesPackage | null;
  allPackages: PurchasesPackage[];
}

export interface RevenueCatPurchaseResult {
  ok: boolean;
  isPremium: boolean;
  cancelled?: boolean;
  error?: string;
}

let configuredFlag = false;
let configuredUid: string | null = null;

/**
 * Resolve the RevenueCat public SDK key for the given platform.
 * Returns an empty string if missing or on web.
 */
export function getRevenueCatApiKey(platform: string = Platform.OS): string {
  const extraRc = (Constants.expoConfig?.extra as { revenueCat?: { androidApiKey?: string; iosApiKey?: string } } | undefined)?.revenueCat;
  if (platform === 'android') {
    const key = process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY || extraRc?.androidApiKey || '';
    return key.trim();
  }
  if (platform === 'ios') {
    const key = process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY || extraRc?.iosApiKey || '';
    return key.trim();
  }
  return '';
}

/**
 * True only on Android/iOS when a non-empty RevenueCat public SDK key is configured.
 * When false, in-app purchases are hidden and the app operates cleanly on the free tier.
 */
export function isRevenueCatConfigured(platform: string = Platform.OS): boolean {
  return getRevenueCatApiKey(platform).length > 0;
}

/**
 * Pure check for the single patient entitlement ("premium") in a RevenueCat CustomerInfo object.
 */
export function hasActiveRevenueCatEntitlement(
  customerInfo: Partial<CustomerInfo> | null | undefined,
  entitlementId: string = REVENUECAT_ENTITLEMENT_ID
): boolean {
  return Boolean(customerInfo?.entitlements?.active?.[entitlementId]);
}

/**
 * Configure RevenueCat with the signed-in user's Firebase UID as appUserID
 * and tag subscriber attribute app=patient for shared webhook routing.
 */
export async function configureRevenueCat(firebaseUid: string | null | undefined): Promise<boolean> {
  if (!firebaseUid || !isRevenueCatConfigured()) {
    return false;
  }

  const apiKey = getRevenueCatApiKey();
  if (!apiKey) return false;

  try {
    if (!configuredFlag) {
      Purchases.configure({ apiKey, appUserID: firebaseUid });
      configuredFlag = true;
      configuredUid = firebaseUid;
    } else if (configuredUid !== firebaseUid) {
      await Purchases.logIn(firebaseUid);
      configuredUid = firebaseUid;
    }
    if (typeof Purchases.setAttributes === 'function') {
      await Purchases.setAttributes({ app: REVENUECAT_APP_ATTRIBUTE });
    }
    return true;
  } catch (error: any) {
    console.warn('[RevenueCat] configure skipped:', error?.code || error?.name || 'error');
    return false;
  }
}

/**
 * Reset RevenueCat user identity on sign-out.
 */
export async function logOutRevenueCat(): Promise<void> {
  if (!configuredFlag) return;
  try {
    await Purchases.logOut();
  } catch (error: any) {
    console.warn('[RevenueCat] logOut skipped:', error?.code || error?.name || 'error');
  } finally {
    configuredUid = null;
  }
}

/**
 * Query RevenueCat for the active "premium" entitlement.
 * Fails closed to { configured: false, isPremium: false } when keys are missing or SDK is unavailable.
 */
export async function checkRevenueCatPremium(): Promise<RevenueCatPremiumState> {
  if (!isRevenueCatConfigured()) {
    return { configured: false, isPremium: false, managementURL: null, expirationDate: null };
  }
  try {
    const info = await Purchases.getCustomerInfo();
    const active = info?.entitlements?.active?.[REVENUECAT_ENTITLEMENT_ID];
    return {
      configured: true,
      isPremium: Boolean(active),
      managementURL: info?.managementURL ?? null,
      expirationDate: active?.expirationDate ?? null,
    };
  } catch (error: any) {
    console.warn('[RevenueCat] getCustomerInfo failed:', error?.code || error?.name || 'error');
    return { configured: true, isPremium: false, managementURL: null, expirationDate: null };
  }
}

/**
 * Load the current RevenueCat offering with monthly and annual packages.
 * Never returns hardcoded prices.
 */
export async function getOfferingsPackages(): Promise<RevenueCatOfferingsResult> {
  if (!isRevenueCatConfigured()) {
    return { configured: false, monthly: null, annual: null, allPackages: [] };
  }
  try {
    const offerings = await Purchases.getOfferings();
    const current = offerings?.current;
    const allPackages = current?.availablePackages ?? [];
    const monthly =
      current?.monthly ??
      allPackages.find((p) => p.packageType === PACKAGE_TYPE.MONTHLY) ??
      null;
    const annual =
      current?.annual ??
      allPackages.find((p) => p.packageType === PACKAGE_TYPE.ANNUAL) ??
      null;
    return {
      configured: true,
      monthly,
      annual,
      allPackages,
    };
  } catch (error: any) {
    console.warn('[RevenueCat] getOfferings failed:', error?.code || error?.name || 'error');
    return { configured: true, monthly: null, annual: null, allPackages: [] };
  }
}

/**
 * Start a store purchase for the selected RevenueCat package.
 */
export async function purchasePackage(pkg: PurchasesPackage): Promise<RevenueCatPurchaseResult> {
  if (!isRevenueCatConfigured()) {
    return { ok: false, isPremium: false, error: 'not_configured' };
  }
  try {
    const { customerInfo } = await Purchases.purchasePackage(pkg);
    const isPremium = hasActiveRevenueCatEntitlement(customerInfo);
    return { ok: isPremium, isPremium };
  } catch (error: any) {
    if (error?.userCancelled) {
      return { ok: false, isPremium: false, cancelled: true };
    }
    console.warn('[RevenueCat] purchasePackage failed:', error?.code || error?.name || 'error');
    return { ok: false, isPremium: false, error: error?.code || 'purchase_failed' };
  }
}

/**
 * Restore prior Google Play / App Store purchases via RevenueCat.
 */
export async function restorePurchases(): Promise<RevenueCatPurchaseResult> {
  if (!isRevenueCatConfigured()) {
    return { ok: false, isPremium: false, error: 'not_configured' };
  }
  try {
    const customerInfo = await Purchases.restorePurchases();
    const isPremium = hasActiveRevenueCatEntitlement(customerInfo);
    return { ok: true, isPremium };
  } catch (error: any) {
    console.warn('[RevenueCat] restorePurchases failed:', error?.code || error?.name || 'error');
    return { ok: false, isPremium: false, error: error?.code || 'restore_failed' };
  }
}

/**
 * Return the platform store subscription management URL.
 */
export function getStoreManagementUrl(
  managementURL?: string | null,
  platform: string = Platform.OS
): string {
  if (managementURL && typeof managementURL === 'string' && managementURL.startsWith('https://')) {
    return managementURL;
  }
  return platform === 'ios' ? STORE_SUBSCRIPTION_URLS.ios : STORE_SUBSCRIPTION_URLS.android;
}

/**
 * Open the Google Play or Apple App Store subscription management page.
 */
export async function openManageSubscription(managementURL?: string | null): Promise<boolean> {
  const url = getStoreManagementUrl(managementURL);
  try {
    await Linking.openURL(url);
    return true;
  } catch (error: any) {
    console.warn('[RevenueCat] openManageSubscription failed:', error?.code || error?.name || 'error');
    return false;
  }
}

/** Test-only helper to reset singleton configuration state between unit tests. */
export function __resetRevenueCatStateForTests(): void {
  configuredFlag = false;
  configuredUid = null;
}
