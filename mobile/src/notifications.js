// Dose reminders: the phone's own notifications (they work with no internet).
// This file is the ONLY one that talks to expo-notifications.
// Every call is wrapped so a notification problem can NEVER crash the app: it only logs a warning.
// Note: remote "push" notifications do not work in Expo Go on Android, but local ones do.
import React from "react";
import { Platform, Text, View } from "react-native";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { saveIntroDone } from "./storage";
import { useApp } from "./theme";
import { BigButton } from "./screens/LoginScreen";

export const CHANNEL_ID = "doses";

// Expo Go is the "store client". Its notification channel code has failed for us, so there we
// fall back to the default channel if our own channel cannot be made.
const inExpoGo = Constants.executionEnvironment === "storeClient";

let channelReady = false; // did the "doses" channel get created?
let giveUpOnChannel = false; // Expo Go only: stop trying after one failure

// Show reminders even while the app is open (current property names, SDK 58)
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
} catch (error) {
  console.warn("Saathi: could not set the notification handler:", error && error.message);
}

// Android needs a "channel" with high importance, so reminders pop up on screen.
// Only the two options Expo documents as required are used: name and importance.
// (No sound, no audio attributes, no lock-screen options, and never a null value.)
// If it fails we just log a warning, and reminders use the default channel instead.
export async function ensureChannel() {
  if (Platform.OS !== "android" || channelReady || giveUpOnChannel) return;
  try {
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: "Dose reminders",
      importance: Notifications.AndroidImportance.HIGH,
    });
    channelReady = true;
  } catch (error) {
    console.warn("Saathi: could not create the notification channel, using the default one:", error && error.message);
    if (inExpoGo) giveUpOnChannel = true; // do not keep trying in Expo Go
  }
}

// The trigger for a reminder. channelId is only added when our channel really exists.
function triggerFor(date) {
  const trigger = { type: Notifications.SchedulableTriggerInputTypes.DATE, date: date };
  if (channelReady) trigger.channelId = CHANNEL_ID;
  return trigger;
}

// Are notifications allowed? { granted, canAskAgain }
export async function getPermission() {
  try {
    const status = await Notifications.getPermissionsAsync();
    return { granted: !!status.granted, canAskAgain: !!status.canAskAgain };
  } catch (error) {
    console.warn("Saathi: could not read the notification permission:", error && error.message);
    return { granted: false, canAskAgain: false };
  }
}

// Ask the user. Android 13+ only shows the question after a channel exists.
// Returns true if allowed. Never throws.
export async function askPermission() {
  try {
    await ensureChannel(); // never throws; at worst the default channel is used
    const status = await Notifications.requestPermissionsAsync();
    return !!status.granted;
  } catch (error) {
    console.warn("Saathi: the notification permission question failed:", error && error.message);
    return false;
  }
}

// Our own reminders have ids starting with "dose-" or "nudge-" (made in sync.js)
function isOurs(id) {
  return id.startsWith("dose-") || id.startsWith("nudge-");
}

// Our scheduled reminders (an empty list if the phone cannot tell us)
async function allOurs() {
  try {
    const all = await Notifications.getAllScheduledNotificationsAsync();
    return all.filter((n) => isOurs(n.identifier));
  } catch (error) {
    console.warn("Saathi: could not list the reminders:", error && error.message);
    return [];
  }
}

// Cancel specific reminders by id (used when a dose is taken while offline)
export async function cancelReminders(ids) {
  for (const id of ids) {
    try {
      await Notifications.cancelScheduledNotificationAsync(id);
    } catch (error) {
      console.warn("Saathi: could not cancel " + id + ":", error && error.message);
    }
  }
}

export async function cancelOurs() {
  const ours = await allOurs();
  for (const n of ours) {
    try {
      await Notifications.cancelScheduledNotificationAsync(n.identifier);
    } catch (error) {
      console.warn("Saathi: could not cancel a reminder:", error && error.message);
    }
  }
}

// reminders: [{ id, date, title, body }]. Each one fires once, at its date.
// One that fails is skipped; the others still get scheduled.
export async function scheduleAll(reminders) {
  await ensureChannel();
  for (const r of reminders) {
    try {
      await Notifications.scheduleNotificationAsync({
        identifier: r.id,
        content: { title: r.title, body: r.body, data: { screen: "Today", reminder: r.id } },
        trigger: triggerFor(r.date),
      });
    } catch (error) {
      console.warn("Saathi: could not schedule " + r.id + ":", error && error.message);
    }
  }
}

// How many dose reminders are waiting (the follow-ups are not counted)
export async function countReminders() {
  const ours = await allOurs();
  return ours.filter((n) => n.identifier.startsWith("dose-")).length;
}

// A test reminder that arrives in 10 seconds. Returns true if it was scheduled.
export async function sendTestReminder() {
  try {
    await ensureChannel();
    await Notifications.scheduleNotificationAsync({
      identifier: "test-reminder",
      content: { title: "Test reminder", body: "Saathi reminders are working.", data: { screen: "Today" } },
      trigger: triggerFor(new Date(Date.now() + 10 * 1000)),
    });
    return true;
  } catch (error) {
    console.warn("Saathi: could not schedule the test reminder:", error && error.message);
    return false;
  }
}

// An alert for the caregiver (missed dose, refill) shown RIGHT NOW. Returns true if it was shown.
// Never throws; a problem is only logged as a warning.
export async function notifyNow(id, title, body) {
  try {
    await ensureChannel();
    await Notifications.scheduleNotificationAsync({
      identifier: id,
      content: { title: title, body: body, data: { screen: "Dashboard", alert: id } },
      // "immediately", on our channel if it exists (otherwise on the default channel)
      trigger: channelReady ? { channelId: CHANNEL_ID } : null,
    });
    return true;
  } catch (error) {
    console.warn("Saathi: could not show the alert " + id + ":", error && error.message);
    return false;
  }
}

// ---------- Opening the app from a reminder ----------

// Is this tap on one of OUR reminders? We check the id AND the "screen" data we put in each reminder,
// so it still works if the phone (or Expo Go) changes the id.
function fromReminder(response) {
  const request = response && response.notification && response.notification.request;
  const id = request && request.identifier;
  const data = request && request.content && request.content.data;
  const ours = (!!id && (isOurs(id) || id === "test-reminder")) || (!!data && data.screen === "Today");
  console.warn("Saathi: a notification was tapped. id=" + id + ", ours=" + ours);
  return ours;
}

// Call back when the user taps a reminder while the app is running. Returns a function that stops listening.
export function onReminderTap(callback) {
  try {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      if (fromReminder(response)) callback();
    });
    console.warn("Saathi: the reminder-tap listener is registered");
    return () => subscription.remove();
  } catch (error) {
    console.warn("Saathi: could not listen for reminder taps:", error && error.message);
    return () => {};
  }
}

// Was the app OPENED by tapping a reminder? (checked at start, and again each time the app comes to the front)
export async function openedByReminder() {
  try {
    const response = await Notifications.getLastNotificationResponseAsync();
    if (!response) return false;
    if (!fromReminder(response)) return false;
    await Notifications.clearLastNotificationResponseAsync(); // so it is not used twice
    return true;
  } catch (error) {
    console.warn("Saathi: could not check how the app was opened:", error && error.message);
    return false;
  }
}

// ---------- The friendly screen shown BEFORE the phone asks for permission ----------

export function ReminderIntro({ onDone }) {
  const { colors } = useApp();

  // Whatever happens, this screen must end and the app must go on
  async function finish(ask) {
    try {
      if (ask) await askPermission();
      await saveIntroDone();
    } catch (error) {
      console.warn("Saathi: reminder question problem:", error && error.message);
    }
    onDone(); // App.js then sets up the reminders
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: 24, justifyContent: "center", gap: 16 }}>
      <Text accessibilityRole="header" style={{ fontSize: 28, fontWeight: "800", color: colors.text, textAlign: "center" }}>
        Medicine reminders
      </Text>
      <Text style={{ fontSize: 20, color: colors.text, textAlign: "center", marginBottom: 8 }}>
        Saathi will remind you when it is time for a medicine.
      </Text>
      <BigButton label="Turn on reminders" onPress={() => finish(true)} />
      <BigButton label="Not now" kind="secondary" onPress={() => finish(false)} />
    </View>
  );
}
