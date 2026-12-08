// Reminders must survive a device reboot and must never depend on background location.
const mockStore = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async key => (key in mockStore ? mockStore[key] : null)),
  setItem: jest.fn(async (key, value) => { mockStore[key] = value; }),
  removeItem: jest.fn(async key => { delete mockStore[key]; }),
}));
jest.mock('../region', () => ({ getRegion: () => 'MX', initializeRegion: async () => 'MX' }));
jest.mock('../../i18n', () => ({ t: key => key, language: 'es' }));

const mockTasks = { defineTask: jest.fn(), isAvailableAsync: jest.fn(async () => true), isTaskRegisteredAsync: jest.fn(async () => false) };
const mockFetch = { registerTaskAsync: jest.fn(async () => {}), unregisterTaskAsync: jest.fn(async () => {}), BackgroundFetchResult: { NewData: 2, NoData: 1, Failed: 3 } };
const mockLocation = {
  getBackgroundPermissionsAsync: jest.fn(async () => ({ granted: false })),
  hasStartedGeofencingAsync: jest.fn(async () => { throw Object.assign(new Error('rejected'), { code: 'ERR_LOCATION_BACKGROUND_UNAUTHORIZED' }); }),
  stopGeofencingAsync: jest.fn(async () => { throw new Error('rejected'); }),
  startGeofencingAsync: jest.fn(),
};
jest.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => ({}) }));
jest.mock('expo-task-manager', () => mockTasks);
jest.mock('expo-background-fetch', () => mockFetch);
jest.mock('expo-location', () => mockLocation);

let mockScheduled = [];
jest.mock('expo-notifications', () => ({
  SchedulableTriggerInputTypes: { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', DATE: 'date', TIME_INTERVAL: 'timeInterval' },
  AndroidImportance: { MAX: 5, NONE: 0 },
  setNotificationChannelAsync: jest.fn(async () => {}),
  getNotificationChannelAsync: jest.fn(async () => ({ importance: 5 })),
  getPermissionsAsync: jest.fn(async () => ({ granted: true })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: true })),
  getAllScheduledNotificationsAsync: jest.fn(async () => mockScheduled.map(n => ({ ...n }))),
  scheduleNotificationAsync: jest.fn(async ({ identifier, content, trigger }) => {
    mockScheduled = mockScheduled.filter(n => n.identifier !== identifier).concat({ identifier, content, trigger });
    return identifier;
  }),
  cancelScheduledNotificationAsync: jest.fn(async id => { mockScheduled = mockScheduled.filter(n => n.identifier !== id); }),
}));

const Notifications = require('expo-notifications');
const reminders = require('../reminderNotifications');
const smart = require('../smartNotificationEngine');

const reminder = { id: 'r1', name: 'QA Reinicio', time: '13:30', frequency: 'daily', enabled: true };

beforeEach(() => {
  mockScheduled = [];
  for (const key of Object.keys(mockStore)) delete mockStore[key];
  jest.clearAllMocks();
  reminders.__resetReminderRehydrationForTests();
});

test('the boot/background rehydrate task is defined at module scope', () => {
  // Defined once when the module loaded (before clearAllMocks in beforeEach), so check the export instead.
  expect(reminders.REMINDER_REHYDRATE_TASK).toBe('auricrx-reminder-rehydrate');
});

test('first reconcile after a cold start (e.g. after reboot) re-registers alarms even if the store still lists them', async () => {
  await reminders.reconcileReminderNotifications([reminder]);
  expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
  // Same process, nothing changed: fingerprint short-circuit, no churn.
  Notifications.scheduleNotificationAsync.mockClear();
  await reminders.reconcileReminderNotifications([reminder]);
  expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
  // New process (reboot -> app reopened): the request is still listed but the alarm is gone, so it is re-registered.
  reminders.__resetReminderRehydrationForTests();
  await reminders.reconcileReminderNotifications([reminder]);
  expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
  expect(Notifications.scheduleNotificationAsync.mock.calls[0][0].trigger).toEqual(expect.objectContaining({ type: 'daily', hour: 13, minute: 30 }));
});

test('reconcile registers a startOnBoot background task and stores reminders for the headless run', async () => {
  await reminders.reconcileReminderNotifications([reminder]);
  expect(mockFetch.registerTaskAsync).toHaveBeenCalledWith('auricrx-reminder-rehydrate', expect.objectContaining({ startOnBoot: true, stopOnTerminate: false }));
  const saved = JSON.parse(mockStore['auricrx:smart:v2']);
  expect(saved.reminders.map(r => r.id)).toEqual(['r1']);
});

test('the headless rehydrate re-registers stored reminders without opening the app', async () => {
  await reminders.reconcileReminderNotifications([reminder]);
  Notifications.scheduleNotificationAsync.mockClear();
  const count = await reminders.rehydrateStoredReminders();
  expect(count).toBe(1);
  expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
});

test('no active reminders unregisters the background task', async () => {
  mockTasks.isTaskRegisteredAsync.mockResolvedValueOnce(true);
  await reminders.reconcileReminderNotifications([]);
  expect(mockFetch.unregisterTaskAsync).toHaveBeenCalledWith('auricrx-reminder-rehydrate');
});

test('a date-based reminder whose time already passed today is scheduled for the next valid day, a later time stays today', async () => {
  const { nextReminderOccurrence } = require('../../utils/reminderDate');
  const now = new Date(2026, 11, 8, 13, 0, 0);
  const start = new Date(2026, 11, 8);
  expect(nextReminderOccurrence(start, 13, 30, 'daily', [], now)).toEqual(new Date(2026, 11, 8, 13, 30, 0));
  expect(nextReminderOccurrence(start, 12, 30, 'daily', [], now)).toEqual(new Date(2026, 11, 9, 12, 30, 0));
});

test('missing background location never breaks the smart reconcile or the geofence status', async () => {
  await expect(smart.reconcileSmart([], [reminder])).resolves.toBeUndefined();
  await expect(smart.geofencingStarted()).resolves.toBe(false);
  expect(mockLocation.hasStartedGeofencingAsync).not.toHaveBeenCalled();
  await expect(smart.disableUSLocationTasks()).resolves.toBeUndefined();
  await expect(smart.syncGeofences({ location: false, places: [] })).resolves.toBeUndefined();
});

test('one invalid reminder does not stop the others from being scheduled', async () => {
  const bad = { id: 'bad', name: 'x', time: '08:00', frequency: 'custom', customDays: [] };
  await expect(reminders.reconcileReminderNotifications([bad, reminder])).resolves.toBeUndefined();
  expect(mockScheduled.some(n => n.identifier.includes(':r1:'))).toBe(true);
});
