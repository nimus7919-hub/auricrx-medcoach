import {
  buildStoreOpenUrls,
  decideStoreUpdatePopup,
  fetchStoreVersionInfo,
  openStoreUrls,
  parseBuild,
  parseStoreVersionResponse,
  shouldRecheckOnForeground,
  STORE_UPDATE_POPUP_CONFIG,
} from '../updateNotice/storeUpdatePopup';
import { compareVersions, isRemoteNewer } from '../updateNotice/versionCompare';

const remote = (extra: Partial<{ latestVersion: string | null; latestBuild: string | null; minSupportedBuild: string | null; storeUrl: string | null }> = {}) => ({
  latestVersion: null,
  latestBuild: null,
  minSupportedBuild: null,
  storeUrl: 'https://play.google.com/store/apps/details?id=com.auricrx.medcoach',
  ...extra,
});

describe('version comparison', () => {
  it('orders dotted versions numerically, not lexically', () => {
    expect(compareVersions('1.1.0', '1.2.0')).toBeLessThan(0);
    expect(compareVersions('1.9.0', '1.10.0')).toBeLessThan(0);
    expect(compareVersions('2.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.1', '1.1.0')).toBe(0);
  });

  it('returns null for invalid versions', () => {
    expect(compareVersions(null, '1.0.0')).toBeNull();
    expect(compareVersions('abc', '1.0.0')).toBeNull();
  });

  it('isRemoteNewer is strict', () => {
    expect(isRemoteNewer('1.1.0', '1.1.1')).toBe(true);
    expect(isRemoteNewer('1.1.0', '1.1.0')).toBe(false);
    expect(isRemoteNewer('1.2.0', '1.1.0')).toBe(false);
  });

  it('parseBuild accepts only whole numbers', () => {
    expect(parseBuild('17')).toBe(17);
    expect(parseBuild(6)).toBe(6);
    expect(parseBuild('1.1')).toBeNull();
    expect(parseBuild('')).toBeNull();
    expect(parseBuild(null)).toBeNull();
  });
});

describe('popup decision', () => {
  const installed = { version: '1.1.0', build: '14' };

  it('shows nothing when the server has no info (env vars unset) or the request failed', () => {
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: null }).show).toBe(false);
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote() })).toMatchObject({ show: false, reason: 'no-info' });
  });

  it('shows nothing when the installed version is current or newer', () => {
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ latestVersion: '1.1.0' }) })).toMatchObject({ show: false, reason: 'up-to-date' });
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ latestVersion: '1.0.0' }) }).show).toBe(false);
  });

  it('shows an optional popup when the store version is newer', () => {
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ latestVersion: '1.2.0' }) })).toEqual({
      show: true, required: false, reason: 'newer-version',
    });
  });

  it('shows an optional popup when the version is the same but the store build is newer', () => {
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ latestVersion: '1.1.0', latestBuild: '17' }) })).toEqual({
      show: true, required: false, reason: 'newer-build',
    });
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ latestVersion: '1.1.0', latestBuild: '14' }) }).show).toBe(false);
  });

  it('compares builds alone when the server sends no latestVersion', () => {
    expect(decideStoreUpdatePopup({ platform: 'ios', installed: { version: '1.1.0', build: '6' }, remote: remote({ latestBuild: '7', storeUrl: 'https://apps.apple.com/app/id1' }) })).toMatchObject({ show: true, reason: 'newer-build' });
  });

  it('makes the popup required when the build is below minSupportedBuild', () => {
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ minSupportedBuild: '15' }) })).toEqual({
      show: true, required: true, reason: 'below-minimum',
    });
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ minSupportedBuild: '14' }) }).show).toBe(false);
  });

  it('required popup still shows after "Later" was tapped; optional popup does not', () => {
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ minSupportedBuild: '15' }), dismissedThisSession: true }).show).toBe(true);
    expect(decideStoreUpdatePopup({ platform: 'android', installed, remote: remote({ latestVersion: '1.2.0' }), dismissedThisSession: true })).toMatchObject({ show: false, reason: 'dismissed' });
  });

  it('does not force an update when the installed build is unknown', () => {
    expect(decideStoreUpdatePopup({ platform: 'android', installed: { version: '1.1.0', build: null }, remote: remote({ minSupportedBuild: '15' }) }).show).toBe(false);
  });

  it('shows nothing on iOS when there is no App Store URL to open', () => {
    expect(decideStoreUpdatePopup({ platform: 'ios', installed, remote: remote({ latestVersion: '1.2.0', storeUrl: '' }) })).toMatchObject({ show: false, reason: 'no-store-url' });
  });

  it('shows nothing on web', () => {
    expect(decideStoreUpdatePopup({ platform: 'web', installed, remote: remote({ latestVersion: '9.0.0' }) }).show).toBe(false);
  });
});

describe('foreground throttle', () => {
  it('re-checks at most every 12 hours', () => {
    const h = 60 * 60 * 1000;
    expect(STORE_UPDATE_POPUP_CONFIG.FOREGROUND_CHECK_INTERVAL_MS).toBe(12 * h);
    expect(shouldRecheckOnForeground(null, 0)).toBe(true);
    expect(shouldRecheckOnForeground(0, 11 * h)).toBe(false);
    expect(shouldRecheckOnForeground(0, 12 * h)).toBe(true);
  });
});

describe('store links', () => {
  it('Android uses market:// with the https Play listing fallback', () => {
    expect(buildStoreOpenUrls('android', null)).toEqual({
      primaryUrl: 'market://details?id=com.auricrx.medcoach',
      fallbackUrl: 'https://play.google.com/store/apps/details?id=com.auricrx.medcoach',
    });
  });

  it('iOS uses the server App Store URL, or nothing when empty', () => {
    expect(buildStoreOpenUrls('ios', 'https://apps.apple.com/app/id1')).toEqual({ primaryUrl: 'https://apps.apple.com/app/id1', fallbackUrl: null });
    expect(buildStoreOpenUrls('ios', '')).toBeNull();
  });

  it('falls back to https when market:// cannot be opened', async () => {
    const openURL = jest.fn().mockRejectedValueOnce(new Error('no play store')).mockResolvedValueOnce(undefined);
    const ok = await openStoreUrls(buildStoreOpenUrls('android', null)!, { openURL });
    expect(ok).toBe(true);
    expect(openURL.mock.calls.map((c) => c[0])).toEqual([
      'market://details?id=com.auricrx.medcoach',
      'https://play.google.com/store/apps/details?id=com.auricrx.medcoach',
    ]);
  });
});

describe('fetch and response parsing', () => {
  const apiBase = 'https://auricrx-medcoach.onrender.com';
  const jsonResponse = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

  it('parses the flat and nested shapes', () => {
    expect(parseStoreVersionResponse({ ok: true, platform: 'android', latestVersion: '1.2.0', latestBuild: '18', minSupportedBuild: null, storeUrl: 'https://x' }, 'android')).toEqual({
      latestVersion: '1.2.0', latestBuild: '18', minSupportedBuild: null, storeUrl: 'https://x',
    });
    expect(parseStoreVersionResponse({ ok: true, android: { latestVersion: '1.0.0' }, ios: { latestVersion: '1.2.0', latestBuild: 7 } }, 'ios')).toEqual({
      latestVersion: '1.2.0', latestBuild: '7', minSupportedBuild: null, storeUrl: null,
    });
  });

  it('calls the public endpoint for its platform', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse(200, { platform: 'android', latestVersion: '1.2.0', storeUrl: 'https://play' }));
    const info = await fetchStoreVersionInfo({ platform: 'android', apiBase, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`${apiBase}/api/app/version?platform=android&app=patient`);
    expect(info?.latestVersion).toBe('1.2.0');
  });

  it('returns null (no popup) on network failure, 404, or bad JSON', async () => {
    const fail = jest.fn().mockRejectedValue(new Error('offline'));
    expect(await fetchStoreVersionInfo({ platform: 'android', apiBase, fetchImpl: fail as unknown as typeof fetch })).toBeNull();
    const notFound = jest.fn().mockResolvedValue(jsonResponse(404, {}));
    expect(await fetchStoreVersionInfo({ platform: 'android', apiBase, fetchImpl: notFound as unknown as typeof fetch })).toBeNull();
    const badJson = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => { throw new Error('bad'); } });
    expect(await fetchStoreVersionInfo({ platform: 'android', apiBase, fetchImpl: badJson as unknown as typeof fetch })).toBeNull();
  });
});
