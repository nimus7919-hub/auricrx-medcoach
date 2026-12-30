/**
 * RevenueCat (react-native-purchases) wrapper for the doctor app.
 *
 * - Configures with the platform public SDK key (EXPO_PUBLIC_RC_DOCTOR_IOS_KEY /
 *   EXPO_PUBLIC_RC_DOCTOR_ANDROID_KEY). These are public SDK keys, not secrets, but only
 *   placeholders live in the repo.
 * - logIn(firebaseUid) after Firebase auth, logOut() on sign-out, subscriber attribute app=doctor.
 * - Degrades gracefully: missing keys, jest, Expo Go / missing native module, or any SDK error
 *   => purchases "unavailable"; the app keeps working and treats the store hint as free.
 * - Never writes the plan flag. doctorProfiles/{uid}.doctorPlan is written only by the server.
 */

import { Platform } from 'react-native';
import {
  DOCTOR_APP_ATTRIBUTE,
  isPurchaseCancelled,
  paywallPackages,
  type CustomerInfoLike,
  type OfferingsLike,
  type PaywallPackage,
} from './doctorEntitlements';

export type PurchasesSdkLike = {
  configure(options: { apiKey: string; appUserID?: string | null }): void;
  logIn(appUserID: string): Promise<{ customerInfo: unknown }>;
  logOut(): Promise<unknown>;
  setAttributes(attributes: { [key: string]: string | null }): Promise<void>;
  getOfferings(): Promise<unknown>;
  getCustomerInfo(): Promise<unknown>;
  purchasePackage(aPackage: unknown): Promise<{ customerInfo: unknown }>;
  restorePurchases(): Promise<unknown>;
  isConfigured?(): Promise<boolean>;
};

export type PurchasesKeys = { ios?: string; android?: string };

export type UnavailableReason = 'test_env' | 'missing_key' | 'unsupported_platform' | 'native_unavailable' | 'error';

export type PurchasesAvailability =
  | { available: true }
  | { available: false; reason: UnavailableReason };

/** Public SDK keys. Direct property access so Expo inlines EXPO_PUBLIC_* at build time. */
export function readPurchasesKeys(): PurchasesKeys {
  return {
    ios: process.env.EXPO_PUBLIC_RC_DOCTOR_IOS_KEY,
    android: process.env.EXPO_PUBLIC_RC_DOCTOR_ANDROID_KEY,
  };
}

/** A usable key is non-empty and not a placeholder. */
export function normalizeKey(raw: string | undefined | null): string | null {
  const k = (raw || '').trim();
  if (!k) return null;
  if (/^(replace|placeholder|your[_-]|<)/i.test(k) || /placeholder/i.test(k)) return null;
  return k;
}

export function selectPlatformKey(platform: string, keys: PurchasesKeys): string | null {
  if (platform === 'ios') return normalizeKey(keys.ios);
  if (platform === 'android') return normalizeKey(keys.android);
  return null;
}

export function isTestEnvironment(): boolean {
  return typeof process !== 'undefined' && (!!process.env?.JEST_WORKER_ID || process.env?.NODE_ENV === 'test');
}

function defaultLoadSdk(): PurchasesSdkLike | null {
  try {
    // Lazy require: keeps the native module out of the startup path and lets tests mock it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('react-native-purchases');
    const sdk = (mod && (mod.default || mod)) as PurchasesSdkLike | undefined;
    return sdk && typeof sdk.configure === 'function' ? sdk : null;
  } catch {
    return null;
  }
}

type Deps = {
  loadSdk: () => PurchasesSdkLike | null;
  keys: () => PurchasesKeys;
  platform: () => string;
  isTest: () => boolean;
};

const defaultDeps: Deps = {
  loadSdk: defaultLoadSdk,
  keys: readPurchasesKeys,
  platform: () => Platform.OS,
  isTest: isTestEnvironment,
};

let deps: Deps = defaultDeps;
let sdk: PurchasesSdkLike | null = null;
let configured = false;
let availability: PurchasesAvailability | null = null;
let currentUid: string | null = null;
let rawPackages = new Map<string, unknown>();

/** Test hook: replace platform/SDK/key dependencies and reset state. */
export function __setPurchasesDepsForTests(overrides: Partial<Deps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
  sdk = null;
  configured = false;
  availability = null;
  currentUid = null;
  rawPackages = new Map();
}

/**
 * Configure once. Safe to call repeatedly. Never throws.
 */
export function ensurePurchasesConfigured(initialUid?: string | null): PurchasesAvailability {
  if (availability && (availability.available || availability.reason !== 'error')) return availability;
  try {
    if (deps.isTest() && deps.loadSdk === defaultLoadSdk) {
      availability = { available: false, reason: 'test_env' };
      return availability;
    }
    const platform = deps.platform();
    if (platform !== 'ios' && platform !== 'android') {
      availability = { available: false, reason: 'unsupported_platform' };
      return availability;
    }
    const apiKey = selectPlatformKey(platform, deps.keys());
    if (!apiKey) {
      availability = { available: false, reason: 'missing_key' };
      return availability;
    }
    sdk = deps.loadSdk();
    if (!sdk) {
      availability = { available: false, reason: 'native_unavailable' };
      return availability;
    }
    sdk.configure(initialUid ? { apiKey, appUserID: initialUid } : { apiKey });
    configured = true;
    if (initialUid) currentUid = initialUid;
    availability = { available: true };
    return availability;
  } catch {
    sdk = null;
    configured = false;
    availability = { available: false, reason: 'error' };
    return availability;
  }
}

export function getPurchasesAvailability(): PurchasesAvailability {
  return availability ?? ensurePurchasesConfigured();
}

async function setDoctorAttribute(): Promise<void> {
  try {
    await sdk?.setAttributes({ [DOCTOR_APP_ATTRIBUTE.key]: DOCTOR_APP_ATTRIBUTE.value });
  } catch {
    // Attribute is informational for the webhook; never block on it.
  }
}

/**
 * Identify the signed-in doctor with RevenueCat using the Firebase uid (the webhook's app_user_id).
 * Returns the customer info, or null when unavailable / failed.
 */
export async function identifyDoctor(uid: string | null | undefined): Promise<CustomerInfoLike> {
  const id = typeof uid === 'string' ? uid.trim() : '';
  if (!id) return null;
  const a = ensurePurchasesConfigured(id);
  if (!a.available || !sdk || !configured) return null;
  try {
    let info: unknown = null;
    if (currentUid !== id) {
      const res = await sdk.logIn(id);
      currentUid = id;
      info = res?.customerInfo ?? null;
    } else {
      info = await sdk.getCustomerInfo();
    }
    await setDoctorAttribute();
    return (info as CustomerInfoLike) ?? null;
  } catch {
    return null;
  }
}

/** Sign-out: reset RevenueCat to an anonymous id. Never throws. */
export async function logOutDoctor(): Promise<void> {
  currentUid = null;
  if (!availability?.available || !sdk || !configured) return;
  try {
    await sdk.logOut();
  } catch {
    // e.g. already anonymous; ignore.
  }
}

export async function getDoctorCustomerInfo(): Promise<CustomerInfoLike> {
  if (!availability?.available || !sdk || !configured || !currentUid) return null;
  try {
    return ((await sdk.getCustomerInfo()) as CustomerInfoLike) ?? null;
  } catch {
    return null;
  }
}

export async function loadDoctorPaywallPackages(): Promise<PaywallPackage[]> {
  rawPackages = new Map();
  if (!availability?.available || !sdk || !configured) return [];
  try {
    const offerings = (await sdk.getOfferings()) as OfferingsLike;
    const list = offerings?.current?.availablePackages;
    if (Array.isArray(list)) {
      for (const p of list) {
        const id = (p as { identifier?: unknown } | null)?.identifier;
        if (typeof id === 'string' && id) rawPackages.set(id, p);
      }
    }
    return paywallPackages(offerings);
  } catch {
    return [];
  }
}

export type PurchaseOutcome =
  | { status: 'purchased'; customerInfo: CustomerInfoLike }
  | { status: 'cancelled' }
  | { status: 'unavailable' }
  | { status: 'failed' };

export async function purchaseDoctorPackage(identifier: string): Promise<PurchaseOutcome> {
  if (!availability?.available || !sdk || !configured) return { status: 'unavailable' };
  const pkg = rawPackages.get(identifier);
  if (!pkg) return { status: 'failed' };
  try {
    const res = await sdk.purchasePackage(pkg);
    return { status: 'purchased', customerInfo: (res?.customerInfo as CustomerInfoLike) ?? null };
  } catch (e) {
    if (isPurchaseCancelled(e)) return { status: 'cancelled' };
    return { status: 'failed' };
  }
}

export type RestoreOutcome =
  | { status: 'restored'; customerInfo: CustomerInfoLike }
  | { status: 'unavailable' }
  | { status: 'failed' };

export async function restoreDoctorPurchases(): Promise<RestoreOutcome> {
  if (!availability?.available || !sdk || !configured) return { status: 'unavailable' };
  try {
    const info = (await sdk.restorePurchases()) as CustomerInfoLike;
    return { status: 'restored', customerInfo: info ?? null };
  } catch {
    return { status: 'failed' };
  }
}
