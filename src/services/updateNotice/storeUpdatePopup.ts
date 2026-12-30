/**
 * Store "update available" popup: pure decision logic + the public version fetch.
 *
 * The app asks GET /api/app/version?platform=android|ios (public, no auth) for
 * { latestVersion, latestBuild, minSupportedBuild, storeUrl } and compares it with the
 * installed native version / build (expo-application).
 *
 *  - installed build < minSupportedBuild            -> required popup (cannot be dismissed)
 *  - latestVersion newer than installed version     -> optional popup
 *  - same version but latestBuild > installed build -> optional popup
 *  - anything missing, invalid, or a failed request -> no popup (never blocks the app)
 */
import { UPDATE_NOTICE_CONFIG } from '../../config/updateNotice';
import { compareVersions } from './versionCompare';
import type { StorePlatform } from './storeVersion';

export const STORE_UPDATE_POPUP_CONFIG = {
  /** Foreground re-checks are throttled to once every 12 hours (a cold start always checks). */
  FOREGROUND_CHECK_INTERVAL_MS: 12 * 60 * 60 * 1000,
  FETCH_TIMEOUT_MS: 8000,
  VERSION_PATH: '/api/app/version',
} as const;

export interface StoreVersionInfo {
  latestVersion: string | null;
  latestBuild: string | null;
  minSupportedBuild: string | null;
  storeUrl: string | null;
}

export interface InstalledAppInfo {
  version: string | null;
  build: string | null;
}

export type StoreUpdateDecision =
  | { show: false; required: false; reason: 'no-info' | 'up-to-date' | 'dismissed' | 'no-store-url' }
  | { show: true; required: boolean; reason: 'below-minimum' | 'newer-version' | 'newer-build' };

export function parseBuild(value: unknown): number | null {
  if (value == null) return null;
  const s = String(value).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function str(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s || null;
}

/** Accepts the flat (?platform=) or nested ({ android, ios }) response shape. */
export function parseStoreVersionResponse(body: unknown, platform: StorePlatform): StoreVersionInfo | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as Record<string, unknown>;
  const nested = root[platform];
  const record: Record<string, unknown> =
    nested && typeof nested === 'object'
      ? (nested as Record<string, unknown>)
      : root.platform && root.platform !== platform
        ? {}
        : root;
  return {
    latestVersion: str(record.latestVersion),
    latestBuild: str(record.latestBuild),
    minSupportedBuild: str(record.minSupportedBuild),
    storeUrl: str(record.storeUrl),
  };
}

export interface DecideInput {
  platform: StorePlatform | string;
  installed: InstalledAppInfo;
  remote: StoreVersionInfo | null;
  /** True after the patient tapped "Later" in this app session. */
  dismissedThisSession?: boolean;
}

export function decideStoreUpdatePopup({
  platform,
  installed,
  remote,
  dismissedThisSession,
}: DecideInput): StoreUpdateDecision {
  if (platform !== 'ios' && platform !== 'android') return { show: false, required: false, reason: 'no-info' };
  if (!remote) return { show: false, required: false, reason: 'no-info' };

  const installedBuild = parseBuild(installed.build);
  const minBuild = parseBuild(remote.minSupportedBuild);
  const belowMinimum = installedBuild != null && minBuild != null && installedBuild < minBuild;

  let newer: 'newer-version' | 'newer-build' | null = null;
  if (remote.latestVersion && installed.version) {
    const cmp = compareVersions(installed.version, remote.latestVersion);
    if (cmp != null && cmp < 0) newer = 'newer-version';
    if (cmp === 0) {
      const latestBuild = parseBuild(remote.latestBuild);
      if (installedBuild != null && latestBuild != null && installedBuild < latestBuild) newer = 'newer-build';
    }
  } else if (!remote.latestVersion) {
    const latestBuild = parseBuild(remote.latestBuild);
    if (installedBuild != null && latestBuild != null && installedBuild < latestBuild) newer = 'newer-build';
  }

  if (!belowMinimum && !newer) {
    const known = Boolean(remote.latestVersion || remote.latestBuild || remote.minSupportedBuild);
    return { show: false, required: false, reason: known ? 'up-to-date' : 'no-info' };
  }

  // iOS has no built-in store link; without a server storeUrl there is nowhere to send the patient.
  const hasTarget = platform === 'android' || Boolean(remote.storeUrl);
  if (!hasTarget) return { show: false, required: false, reason: 'no-store-url' };

  if (belowMinimum) return { show: true, required: true, reason: 'below-minimum' };
  if (dismissedThisSession) return { show: false, required: false, reason: 'dismissed' };
  return { show: true, required: false, reason: newer as 'newer-version' | 'newer-build' };
}

/** Should a return to the foreground trigger a new check? */
export function shouldRecheckOnForeground(lastCheckedAtMs: number | null, nowMs: number): boolean {
  if (lastCheckedAtMs == null || !Number.isFinite(lastCheckedAtMs)) return true;
  return nowMs - lastCheckedAtMs >= STORE_UPDATE_POPUP_CONFIG.FOREGROUND_CHECK_INTERVAL_MS;
}

export interface StoreOpenUrls {
  primaryUrl: string;
  fallbackUrl: string | null;
}

/** Android: market:// first, https Play listing as fallback. iOS: the App Store URL from the server. */
export function buildStoreOpenUrls(
  platform: StorePlatform,
  storeUrl: string | null | undefined,
  androidPackage: string = UPDATE_NOTICE_CONFIG.ANDROID_PACKAGE,
): StoreOpenUrls | null {
  const custom = str(storeUrl);
  if (platform === 'android') {
    return {
      primaryUrl: `market://details?id=${androidPackage}`,
      fallbackUrl: custom || `https://play.google.com/store/apps/details?id=${androidPackage}`,
    };
  }
  if (!custom) return null;
  return { primaryUrl: custom, fallbackUrl: null };
}

export async function openStoreUrls(
  urls: StoreOpenUrls,
  linking: { openURL: (url: string) => Promise<unknown> },
): Promise<boolean> {
  try {
    await linking.openURL(urls.primaryUrl);
    return true;
  } catch {
    if (!urls.fallbackUrl) return false;
  }
  try {
    await linking.openURL(urls.fallbackUrl as string);
    return true;
  } catch {
    return false;
  }
}

/** GET /api/app/version. Returns null on any failure (network, timeout, non-2xx, bad JSON). Never throws. */
export async function fetchStoreVersionInfo(input: {
  platform: StorePlatform;
  apiBase: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<StoreVersionInfo | null> {
  const fetchFn = input.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn || !input.apiBase) return null;
  const base = input.apiBase.replace(/\/+$/, '');
  const url = `${base}${STORE_UPDATE_POPUP_CONFIG.VERSION_PATH}?platform=${encodeURIComponent(input.platform)}&app=${encodeURIComponent(UPDATE_NOTICE_CONFIG.APP_SLUG)}`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), input.timeoutMs ?? STORE_UPDATE_POPUP_CONFIG.FETCH_TIMEOUT_MS)
    : null;
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller?.signal,
    });
    if (!response.ok) return null;
    const body = await response.json();
    return parseStoreVersionResponse(body, input.platform);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
