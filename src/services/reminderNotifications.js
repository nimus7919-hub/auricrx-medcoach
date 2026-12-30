import { readSmart, updateSmart, quietDate, contextualBody, occurrences } from './smartNotificationEngine';
import uiI18n from "../i18n";
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { weekdayNumber } from '../utils/reminderDays';
import { parseReminderTime } from '../utils/reminderTime';
import { normalizeReminderDates, parseReminderDate, nextReminderOccurrence } from '../utils/reminderDate';

// A new ID avoids inheriting the old immutable, low-importance Android channel.
export const REMINDER_CHANNEL = 'medication-reminders-v2';
const OWNER = 'auricrx-reminders-v2';
// Background task that re-registers reminder alarms after a device reboot (startOnBoot) and
// periodically, without opening the app and without any location permission.
export const REMINDER_REHYDRATE_TASK = 'auricrx-reminder-rehydrate';
let Tasks = null, Fetch = null;
try {
  const { requireOptionalNativeModule } = require('expo-modules-core');
  if (requireOptionalNativeModule('ExpoTaskManager')) Tasks = require('expo-task-manager');
  if (requireOptionalNativeModule('ExpoBackgroundFetch')) Fetch = require('expo-background-fetch');
} catch (_) { /* Older binaries: reminders still reconcile when the app is opened. */ }
// Android drops AlarmManager alarms on reboot while expo-notifications still lists the requests as
// scheduled, so a fingerprint match is not proof that an alarm exists. The first reconcile of every
// process (cold start after a reboot, or the headless boot task) re-registers every reminder.
let rehydratedThisProcess = false;
export const __resetReminderRehydrationForTests = () => { rehydratedThisProcess = false; };
let queue = Promise.resolve();
const permissionListeners = new Set();
export const subscribeReminderPermission = (listener) => {
  permissionListeners.add(listener);
  return () => permissionListeners.delete(listener);
};
function publishPermission(granted) {
  permissionListeners.forEach(listener => listener(granted));
  return granted;
}
const serialized = (work) => {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
};
export async function initializeReminderNotifications() {
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(REMINDER_CHANNEL, {
      name: uiI18n.t("ui.recordatoriosReminders"), importance: Notifications.AndroidImportance.MAX,
      sound: 'default', enableVibrate: true, vibrationPattern: [0, 250, 250, 250],
    });
  }
}
export async function ensureReminderPermission(request = false) {
  await initializeReminderNotifications();
  let permission = await Notifications.getPermissionsAsync();
  if (!permission.granted && request && permission.canAskAgain) {
    permission = await Notifications.requestPermissionsAsync();
  }
  if (!permission.granted) return publishPermission(false);
  if (Platform.OS === 'android') {
    const channel = await Notifications.getNotificationChannelAsync(REMINDER_CHANNEL);
    if (channel?.importance === Notifications.AndroidImportance.NONE) {
      return publishPermission(false);
    }
  }
  return publishPermission(true);
}
function triggersFor(reminder) {
  const { hour, minute } = parseReminderTime(reminder.time);
  const base = { hour, minute, channelId: REMINDER_CHANNEL };
  const types = Notifications.SchedulableTriggerInputTypes;
  const now = new Date();
  const dates = normalizeReminderDates(reminder, now, uiI18n.language);
  const anchor = parseReminderDate(dates.startDate);
  const end = dates.endDate ? parseReminderDate(dates.endDate) : null;
  if (end) end.setHours(23, 59, 59, 999);
  let recurring;
  let selected = [];
  switch (reminder.frequency || 'daily') {
    case 'daily': recurring = [{ ...base, type: types.DAILY }]; break;
    case 'weekly': recurring = [{ ...base, type: types.WEEKLY, weekday: anchor.getDay() + 1 }]; break;
    case 'monthly': recurring = [{ ...base, type: types.MONTHLY, day: anchor.getDate() }]; break;
    case 'custom': {
      selected = (reminder.customDays || []).map(weekdayNumber);
      if (!selected.length || selected.some(day => day < 1)) throw new Error(uiI18n.t("ui.seleccionaLosDiasSelectReminderDays"));
      recurring = selected.map(weekday => ({ ...base, type: types.WEEKLY, weekday })); break;
    }
    default: throw new Error(uiI18n.t("ui.unsupportedReminderFrequency"));
  }
  const frequency = reminder.frequency || 'daily';
  const next = nextReminderOccurrence(anchor, hour, minute, frequency, selected, now);
  // Native repeating triggers cannot express a future start or an end date.
  // Reconciliation replenishes this bounded queue when the app becomes active.
  const today = parseReminderDate('', now);
  if (!end && anchor <= today) return recurring;
  const triggers = [];
  let occurrence = next;
  while (triggers.length < 32 && (!end || occurrence <= end)) {
    triggers.push({ type: types.DATE, date: occurrence, channelId: REMINDER_CHANNEL });
    occurrence = nextReminderOccurrence(anchor, hour, minute, frequency, selected, occurrence);
  }
  return triggers;
}
async function upsert(reminder, existing, force = false) {
  const state = await readSmart();
  const body = contextualBody(reminder, state);
  // A bounded queue can express quiet hours, unlike repeating native triggers.
  const triggers = reminder.enabled === false ? [] : state.context ? occurrences(reminder, 32).map(date => ({ type: Notifications.SchedulableTriggerInputTypes.DATE, date: quietDate(date, state), channelId: REMINDER_CHANNEL })) : triggersFor(reminder);
  // The language is part of the fingerprint so a language change reschedules existing reminders (title/body).
  const fingerprint = JSON.stringify({ name: body, lng: uiI18n.language, triggers });
  const previous = existing.filter(n => n.content.data?.owner === OWNER && n.content.data?.reminderId === String(reminder.id));
  if (!force && previous.length === triggers.length && previous.every(n => n.content.data?.fingerprint === fingerprint)) return previous.map(n => n.identifier);
  const ids = [];
  try {
    for (const [index, trigger] of triggers.entries()) {
      const id = await Notifications.scheduleNotificationAsync({
        identifier: `${OWNER}:${reminder.id}:${index}`,
        content: { title: uiI18n.t("ui.recordatorioReminder"), body, sound: 'default',
          data: { owner: OWNER, reminderId: String(reminder.id), fingerprint } }, trigger,
      });
      ids.push(id);
      console.info('[Reminders] scheduled', { id, type: trigger.type });
    }
    for (const old of previous) if (!ids.includes(old.identifier)) await Notifications.cancelScheduledNotificationAsync(old.identifier);
    return ids;
  } catch (error) { console.error('[Reminders] scheduling failed', { reminderId: reminder.id, error }); throw error; }
}
export function saveReminderNotification(reminder) {
  return serialized(async () => {
    if (!await ensureReminderPermission(false)) return [];
    return upsert(reminder, await Notifications.getAllScheduledNotificationsAsync());
  });
}
export function reconcileReminderNotifications(reminders, { force = false } = {}) {
  return serialized(async () => {
    if (!await ensureReminderPermission(false)) return;
    const forceAll = force || !rehydratedThisProcess;
    const existing = await Notifications.getAllScheduledNotificationsAsync();
    const list = Array.isArray(reminders) ? reminders : [];
    // One bad reminder must not stop the others from being scheduled.
    let failures = 0;
    for (const reminder of list) {
      try { await upsert(reminder, existing, forceAll); } catch { failures += 1; }
    }
    const wanted = new Set(list.map(r => String(r.id)));
    for (const n of existing) {
      if (n.content.data?.owner === OWNER && !wanted.has(n.content.data?.reminderId)) {
        await Notifications.cancelScheduledNotificationAsync(n.identifier);
      }
    }
    if (forceAll) rehydratedThisProcess = true;
    if (failures) console.warn('[Reminders] some reminders could not be scheduled', { count: failures });
    // Keep a copy for the headless boot task (no reminder text is sent anywhere).
    await updateSmart({ reminders: list }).catch(() => {});
    await syncReminderRehydrateTask(list.some(r => r.enabled !== false)).catch(() => {});
  });
}

/** Re-registers all stored reminders; used by the boot/background task. */
export async function rehydrateStoredReminders() {
  const state = await readSmart();
  await reconcileReminderNotifications(state.reminders || [], { force: true });
  return (state.reminders || []).length;
}

async function syncReminderRehydrateTask(hasActiveReminders) {
  if (!Tasks || !Fetch || !await Tasks.isAvailableAsync()) return;
  const registered = await Tasks.isTaskRegisteredAsync(REMINDER_REHYDRATE_TASK);
  if (hasActiveReminders && !registered) {
    await Fetch.registerTaskAsync(REMINDER_REHYDRATE_TASK, { minimumInterval: 15 * 60, stopOnTerminate: false, startOnBoot: true });
  } else if (!hasActiveReminders && registered) {
    await Fetch.unregisterTaskAsync(REMINDER_REHYDRATE_TASK);
  }
}

// Task definitions must run in module scope so the headless boot run can find them.
if (Tasks && Fetch) {
  try {
    Tasks.defineTask(REMINDER_REHYDRATE_TASK, async () => {
      try {
        const count = await rehydrateStoredReminders();
        return count ? Fetch.BackgroundFetchResult.NewData : Fetch.BackgroundFetchResult.NoData;
      } catch { return Fetch.BackgroundFetchResult.Failed; }
    });
  } catch (_) { /* Native task runtime unavailable. */ }
}
export async function testReminderNotification() {
  if (!await ensureReminderPermission(false)) return null;
  const id = await Notifications.scheduleNotificationAsync({
    content: { title: uiI18n.t("ui.recordatorioDePruebaTestReminder"), body: uiI18n.t("ai.auricrxMedCoach"), sound: 'default' },
    trigger: { type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL, seconds: 10, repeats: false, channelId: REMINDER_CHANNEL },
  });
  console.info('[Reminders] test scheduled', { id, seconds: 10, channelId: REMINDER_CHANNEL });
  return id;
}
