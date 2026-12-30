/**
 * Public "latest store version" info for the patient app's update popup.
 *
 * GET /api/app/version                 -> { ok, android: {...}, ios: {...} }
 * GET /api/app/version?platform=android|ios -> { ok, platform, latestVersion, latestBuild,
 *                                               minSupportedBuild, storeUrl, android, ios }
 *
 * Values come from env vars (all optional). When a var is unset the field is null,
 * which the app treats as "no update". No auth, no database access.
 *
 *   APP_VERSION_ANDROID_LATEST_VERSION   e.g. "1.1.0"
 *   APP_VERSION_ANDROID_LATEST_BUILD     e.g. "17" (versionCode)
 *   APP_VERSION_ANDROID_MIN_BUILD        builds below this get a non-dismissible popup
 *   APP_VERSION_ANDROID_STORE_URL        default https://play.google.com/store/apps/details?id=com.auricrx.medcoach
 *   APP_VERSION_IOS_LATEST_VERSION
 *   APP_VERSION_IOS_LATEST_BUILD         (CFBundleVersion)
 *   APP_VERSION_IOS_MIN_BUILD
 *   APP_VERSION_IOS_STORE_URL            default "" (no App Store ID on the patient base branch)
 */

const ANDROID_PACKAGE = 'com.auricrx.medcoach';
const DEFAULT_ANDROID_STORE_URL = `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE}`;
const DEFAULT_IOS_STORE_URL = '';

function clean(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function cleanVersion(value) {
  const s = clean(value);
  return s && /^\d+(\.\d+){0,3}$/.test(s) ? s : null;
}

function cleanBuild(value) {
  const s = clean(value);
  return s && /^\d+$/.test(s) ? s : null;
}

function cleanUrl(value, fallback) {
  const s = clean(value);
  if (!s) return fallback;
  return /^https:\/\//i.test(s) ? s : fallback;
}

function platformInfo(env, platform) {
  const prefix = platform === 'ios' ? 'APP_VERSION_IOS_' : 'APP_VERSION_ANDROID_';
  const defaultUrl = platform === 'ios' ? DEFAULT_IOS_STORE_URL : DEFAULT_ANDROID_STORE_URL;
  return {
    latestVersion: cleanVersion(env[`${prefix}LATEST_VERSION`]),
    latestBuild: cleanBuild(env[`${prefix}LATEST_BUILD`]),
    minSupportedBuild: cleanBuild(env[`${prefix}MIN_BUILD`]),
    storeUrl: cleanUrl(env[`${prefix}STORE_URL`], defaultUrl),
  };
}

function buildAppVersionPayload(env = process.env, platform) {
  const android = platformInfo(env, 'android');
  const ios = platformInfo(env, 'ios');
  const p = clean(platform);
  if (p === 'android' || p === 'ios') {
    const info = p === 'android' ? android : ios;
    return { ok: true, platform: p, ...info, android, ios };
  }
  return { ok: true, android, ios };
}

function install(app) {
  app.get('/api/app/version', (req, res) => {
    const platform = req.query && typeof req.query.platform === 'string' ? req.query.platform.toLowerCase() : undefined;
    res.set('Cache-Control', 'public, max-age=300');
    res.json(buildAppVersionPayload(process.env, platform));
  });
}

module.exports = {
  install,
  buildAppVersionPayload,
  ANDROID_PACKAGE,
  DEFAULT_ANDROID_STORE_URL,
  DEFAULT_IOS_STORE_URL,
};
