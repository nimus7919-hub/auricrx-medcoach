// The Health Connect consent / privacy text must follow the app language at read time,
// not freeze in the language that was active when the module loaded.
let mockLanguage = 'es';
jest.mock('../region', () => ({ getRegion: () => 'MX' }));
// '../i18n' is routed to jest.mocks.js by moduleNameMapper, so mock that request id.
jest.mock('../i18n', () => ({ __esModule: true, default: { t: key => `${mockLanguage}:${key}`, exists: () => true } }));
jest.mock('@react-native-async-storage/async-storage', () => ({ getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() }));

const { privacy } = require('../auricHealthConnect');

test('privacy text follows the current app language', () => {
  expect(privacy.title).toBe('es:healthConnect.privacy.title');
  mockLanguage = 'en';
  expect(privacy.title).toBe('en:healthConnect.privacy.title');
  expect(privacy.body).toBe('en:healthConnect.privacy.body');
  expect(privacy.checkbox).toBe('en:healthConnect.privacy.checkbox');
  expect(privacy.disclaimer).toBe('en:healthConnect.privacy.disclaimer');
});

test('consent version still comes from the bundled privacy notice', () => {
  expect(privacy.version).toBe(require('../../../modules/health-connect/privacy.json').version);
});
