const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { install, buildAppVersionPayload, DEFAULT_ANDROID_STORE_URL } = require('./app-version');

const VARS = [
  'APP_VERSION_ANDROID_LATEST_VERSION', 'APP_VERSION_ANDROID_LATEST_BUILD', 'APP_VERSION_ANDROID_MIN_BUILD', 'APP_VERSION_ANDROID_STORE_URL',
  'APP_VERSION_IOS_LATEST_VERSION', 'APP_VERSION_IOS_LATEST_BUILD', 'APP_VERSION_IOS_MIN_BUILD', 'APP_VERSION_IOS_STORE_URL',
];
const saved = {};
let server;
let base;

before(async () => {
  for (const k of VARS) { saved[k] = process.env[k]; delete process.env[k]; }
  const app = express();
  install(app);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const k of VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await new Promise((resolve) => server.close(resolve));
});

test('unset env vars: safe defaults meaning "no update"', () => {
  const body = buildAppVersionPayload({});
  assert.deepEqual(body.android, { latestVersion: null, latestBuild: null, minSupportedBuild: null, storeUrl: DEFAULT_ANDROID_STORE_URL });
  assert.deepEqual(body.ios, { latestVersion: null, latestBuild: null, minSupportedBuild: null, storeUrl: '' });
  assert.equal(DEFAULT_ANDROID_STORE_URL, 'https://play.google.com/store/apps/details?id=com.auricrx.medcoach');
});

test('reads per-platform env vars', () => {
  const env = {
    APP_VERSION_ANDROID_LATEST_VERSION: '1.2.0',
    APP_VERSION_ANDROID_LATEST_BUILD: '18',
    APP_VERSION_ANDROID_MIN_BUILD: '14',
    APP_VERSION_IOS_LATEST_VERSION: '1.2.0',
    APP_VERSION_IOS_LATEST_BUILD: '7',
    APP_VERSION_IOS_STORE_URL: 'https://apps.apple.com/app/id123',
  };
  const body = buildAppVersionPayload(env, 'ios');
  assert.equal(body.platform, 'ios');
  assert.equal(body.latestVersion, '1.2.0');
  assert.equal(body.latestBuild, '7');
  assert.equal(body.minSupportedBuild, null);
  assert.equal(body.storeUrl, 'https://apps.apple.com/app/id123');
  assert.deepEqual(body.android, {
    latestVersion: '1.2.0', latestBuild: '18', minSupportedBuild: '14', storeUrl: DEFAULT_ANDROID_STORE_URL,
  });
});

test('invalid values are ignored (treated as unset)', () => {
  const body = buildAppVersionPayload({
    APP_VERSION_ANDROID_LATEST_VERSION: 'latest',
    APP_VERSION_ANDROID_LATEST_BUILD: '1.2',
    APP_VERSION_ANDROID_MIN_BUILD: '-3',
    APP_VERSION_ANDROID_STORE_URL: 'javascript:alert(1)',
  }, 'android');
  assert.equal(body.latestVersion, null);
  assert.equal(body.latestBuild, null);
  assert.equal(body.minSupportedBuild, null);
  assert.equal(body.storeUrl, DEFAULT_ANDROID_STORE_URL);
});

test('GET /api/app/version is public and returns JSON without auth', async () => {
  const res = await fetch(`${base}/api/app/version?platform=android&app=patient`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.platform, 'android');
  assert.equal(body.latestVersion, null);
  assert.ok(body.android && body.ios);

  process.env.APP_VERSION_ANDROID_LATEST_VERSION = '1.3.0';
  const res2 = await fetch(`${base}/api/app/version`);
  const body2 = await res2.json();
  assert.equal(body2.android.latestVersion, '1.3.0');
  assert.equal(body2.platform, undefined);
  delete process.env.APP_VERSION_ANDROID_LATEST_VERSION;
});

test('unknown platform returns both platforms', async () => {
  const res = await fetch(`${base}/api/app/version?platform=web`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.platform, undefined);
  assert.ok(body.android && body.ios);
});

test('route is mounted in the server entry', () => {
  const src = require('node:fs').readFileSync(require.resolve('./index'), 'utf8');
  assert.match(src, /require\('\.\/app-version'\)\.install\(app\)/);
});
