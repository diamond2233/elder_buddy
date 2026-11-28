// Dose reminders: the phone's own notifications (they work with no internet).
// This file is the ONLY one that talks to expo-notifications.
// Note: remote "push" notifications do not work in Expo Go on Android, but local ones do.
import React from "react";
import { Platform, Text, View } from "react-native";
import * as Notifications from "expo-notifications";
import { saveIntroDone } from "./storage";
import { useApp } from "./theme";
import { BigButton } from "./screens/LoginScreen";

export const CHANNEL_ID = "doses";

// Show reminders even while the app is open (current property names, SDK 58)
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

// Android needs a "channel" with high importance, so reminders pop up on screen
export async function ensureChannel() {
  if (Platform.OS !== "android") return;
  await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
    name: "Dose reminders",
    description: "Reminds you when it is time for a medicine",
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: "#0f766e",
  });
}

// Are notifications allowed? { granted, canAskAgain }
export async function getPermission() {
  const status = await Notifications.getPermissionsAsync();
  return { granted: status.granted, canAskAgain: status.canAskAgain };
}

// Ask the user. Android 13+ only shows the question after the channel exists.
export async function askPermission() {
  await ensureChannel();
  const status = await Notifications.requestPermissionsAsync();
  return status.granted;
}

// Our own reminders have ids starting with "dose-" or "nudge-" (made in sync.js)
function isOurs(id) {
  return id.startsWith("dose-") || id.startsWith("nudge-");
}

async function allOurs() {
  const all = await Notifications.getAllScheduledNotificationsAsync();
  return all.filter((n) => isOurs(n.identifier));
}

export async function cancelOurs() {
  const ours = await allOurs();
  await Promise.all(ours.map((n) => Notifications.cancelScheduledNotificationAsync(n.identifier)));
}

// reminders: [{ id, date, title, body }]. Each one fires once, at its date.
export async function scheduleAll(reminders) {
  await ensureChannel();
  for (const r of reminders) {
    await Notifications.scheduleNotificationAsync({
      identifier: r.id,
      content: { title: r.title, body: r.body, data: { screen: "Today" } },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: r.date, channelId: CHANNEL_ID },
    });
  }
}

// How many dose reminders are waiting (the follow-ups are not counted)
export async function countReminders() {
  const ours = await allOurs();
  return ours.filter((n) => n.identifier.startsWith("dose-")).length;
}

// A test reminder that arrives in 10 seconds
export async function sendTestReminder() {
  await ensureChannel();
  await Notifications.scheduleNotificationAsync({
    identifier: "test-reminder",
    content: { title: "Test reminder", body: "Saathi reminders are working.", data: { screen: "Today" } },
    trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(Date.now() + 10 * 1000), channelId: CHANNEL_ID },
  });
}

// ---------- Opening the app from a reminder ----------

function fromReminder(response) {
  const id = response && response.notification.request.identifier;
  return !!id && (isOurs(id) || id === "test-reminder");
}

// Call back when the user taps a reminder while the app is running. Returns a function that stops listening.
export function onReminderTap(callback) {
  const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
    if (fromReminder(response)) callback();
  });
  return () => subscription.remove();
}

// Was the app OPENED by tapping a reminder? (checked once at start)
export async function openedByReminder() {
  const response = await Notifications.getLastNotificationResponseAsync();
  if (!fromReminder(response)) return false;
  await Notifications.clearLastNotificationResponseAsync(); // so it is not used twice
  return true;
}

// ---------- The friendly screen shown BEFORE the phone asks for permission ----------

export function ReminderIntro({ onDone }) {
  const { colors } = useApp();

  async function turnOn() {
    await askPermission();
    await saveIntroDone();
    onDone(); // App.js then sets up the reminders
  }
  async function notNow() {
    await saveIntroDone();
    onDone();
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: 24, justifyContent: "center", gap: 16 }}>
      <Text accessibilityRole="header" style={{ fontSize: 28, fontWeight: "800", color: colors.text, textAlign: "center" }}>
        Medicine reminders
      </Text>
      <Text style={{ fontSize: 20, color: colors.text, textAlign: "center", marginBottom: 8 }}>
        Saathi will remind you when it is time for a medicine.
      </Text>
      <BigButton label="Turn on reminders" onPress={turnOn} />
      <BigButton label="Not now" kind="secondary" onPress={notNow} />
    </View>
  );
}
