// The native Profile screen: who you are, fingerprint lock (caregivers), dose reminders,
// theme, server address, log out. Each setting is one big tappable row.
import React, { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, Switch, Text, View } from "react-native";
import { REMINDER_DAYS, cleanServerUrl } from "../config";
import * as notifications from "../notifications";
import { useApp } from "../theme";
import { BigButton, ServerAddress } from "./LoginScreen";
import { fingerprintStatus } from "./LockScreen";
import { OfflineStrip } from "./OfflineTodayScreen";

const THEME_NAMES = { light: "Light", dark: "Dark", auto: "Auto (follows your phone)" };

// One big tappable row: a title, the current value, and the word "Change"
function Row({ title, value, onPress, open }) {
  const { colors } = useApp();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={title + ": " + value + ". Tap to change."}
      style={{ minHeight: 64, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, padding: 16, backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16 }}
    >
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 18, fontWeight: "700", color: colors.text }}>{title}</Text>
        <Text style={{ fontSize: 18, color: colors.muted }}>{value}</Text>
      </View>
      <Text style={{ fontSize: 18, fontWeight: "600", color: colors.accent }}>{open ? "Close" : "Change"}</Text>
    </Pressable>
  );
}

// A big row with an on/off switch and one line of explanation
function SwitchRow({ title, description, value, onChange }) {
  const { colors } = useApp();
  return (
    <Pressable
      onPress={() => onChange(!value)}
      accessibilityRole="switch"
      accessibilityLabel={title + ". " + description}
      accessibilityState={{ checked: value }}
      style={{ minHeight: 72, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, padding: 16, backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16 }}
    >
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 18, fontWeight: "700", color: colors.text }}>{title}</Text>
        <Text style={{ fontSize: 16, color: colors.muted }}>{description}</Text>
      </View>
      <Text style={{ fontSize: 18, fontWeight: "700", color: value ? colors.accent : colors.muted }}>{value ? "On" : "Off"}</Text>
      <Switch accessible={false} importantForAccessibility="no" value={value} onValueChange={onChange} trackColor={{ false: colors.border, true: colors.accent }} thumbColor={value ? colors.accentSoft : colors.card} />
    </Pressable>
  );
}

// A short line of explanation under a row
function Note({ text }) {
  const { colors } = useApp();
  return <Text style={{ fontSize: 16, color: colors.muted, paddingHorizontal: 4 }}>{text}</Text>;
}

export default function ProfileScreen() {
  const { colors, me, themeMode, setThemeMode, serverUrl, changeServer, signOut, lockEnabled, setLockEnabled, remindersEnabled, setRemindersEnabled, refreshReminders } = useApp();
  const [open, setOpen] = useState(null); // which row is open: "theme", "server" or nothing
  const [fingerprint, setFingerprint] = useState("ready"); // "ready", "no_hardware" or "not_enrolled"
  const [count, setCount] = useState(null); // reminders waiting
  const [allowed, setAllowed] = useState(true); // may the app show notifications?
  const [testNote, setTestNote] = useState("");
  const isCaregiver = me.role === "caregiver";

  // How many reminders are set, and are notifications allowed?
  const loadReminderInfo = useCallback(async () => {
    try {
      setCount(await notifications.countReminders());
      setAllowed((await notifications.getPermission()).granted);
    } catch (error) {
      setCount(null);
    }
  }, []);

  useEffect(() => {
    fingerprintStatus().then(setFingerprint);
    loadReminderInfo();
  }, []);

  async function toggleReminders(on) {
    await setRemindersEnabled(on);
    await loadReminderInfo();
  }

  async function sendTest() {
    setTestNote("");
    try {
      let granted = (await notifications.getPermission()).granted;
      if (!granted) granted = await notifications.askPermission();
      if (!granted) {
        setTestNote("Notifications are turned off for Saathi. Please turn them on in your phone settings.");
        return;
      }
      const sent = await notifications.sendTestReminder();
      setTestNote(sent ? "A test reminder will arrive in 10 seconds." : "Could not send a test reminder. Please try again.");
      refreshReminders().then(loadReminderInfo);
    } catch (error) {
      setTestNote("Could not send a test reminder. Please try again.");
    }
  }

  async function saveServer(url) {
    if (url === cleanServerUrl(serverUrl)) {
      setOpen(null);
      return;
    }
    await changeServer(url);
    Alert.alert("Server address changed", "Please log in again.");
    await signOut(); // the old login belongs to the old server
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
    <OfflineStrip />
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
      <View style={{ backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 20 }}>
        <Text style={{ fontSize: 28, fontWeight: "800", color: colors.text }}>{me.name}</Text>
        <Text style={{ fontSize: 18, color: colors.muted }}>{(me.role === "caregiver" ? "Caregiver" : "Elder") + " · " + me.household}</Text>
      </View>

      {isCaregiver ? (
        <>
          <SwitchRow
            title="Fingerprint lock"
            description="Ask for your fingerprint when Saathi opens."
            value={lockEnabled}
            onChange={setLockEnabled}
          />
          {fingerprint !== "ready" ? (
            <Note
              text={(fingerprint === "not_enrolled" ? "No fingerprint is set up on this phone." : "This phone has no fingerprint reader.") + " Saathi will ask for your PIN instead."}
            />
          ) : null}
        </>
      ) : null}

      <SwitchRow
        title="Dose reminders"
        description="A reminder on this phone when it is time for a medicine."
        value={remindersEnabled}
        onChange={toggleReminders}
      />
      {remindersEnabled && !allowed ? <Note text="Notifications are turned off for Saathi. Please turn them on in your phone settings." /> : null}
      <BigButton label="Send a test reminder" kind="secondary" onPress={sendTest} />
      {testNote ? <Note text={testNote} /> : null}
      <Note text={"Reminders set for the next " + REMINDER_DAYS + " days: " + (count === null ? "-" : count)} />

      <Row title="Theme" value={THEME_NAMES[themeMode]} open={open === "theme"} onPress={() => setOpen(open === "theme" ? null : "theme")} />
      {open === "theme" ? (
        <View style={{ gap: 8 }}>
          {Object.keys(THEME_NAMES).map((mode) => (
            <Pressable
              key={mode}
              onPress={() => {
                setThemeMode(mode);
                setOpen(null);
              }}
              accessibilityRole="button"
              accessibilityLabel={THEME_NAMES[mode] + (themeMode === mode ? ", selected" : "")}
              style={{ minHeight: 56, justifyContent: "center", paddingHorizontal: 16, backgroundColor: themeMode === mode ? colors.accentSoft : colors.card, borderColor: themeMode === mode ? colors.accent : colors.border, borderWidth: 2, borderRadius: 14 }}
            >
              <Text style={{ fontSize: 18, fontWeight: "600", color: colors.text }}>
                {themeMode === mode ? "✓ " : ""}
                {THEME_NAMES[mode]}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <Row title="Server address" value={serverUrl} open={open === "server"} onPress={() => setOpen(open === "server" ? null : "server")} />
      {open === "server" ? (
        <View style={{ backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 20 }}>
          <ServerAddress saveLabel="Save address" onSave={saveServer} />
        </View>
      ) : null}

      <View style={{ height: 8 }} />
      <BigButton label="Log out" kind="danger" onPress={signOut} />

      <Text style={{ fontSize: 16, color: colors.muted, textAlign: "center", marginTop: 8 }}>Saathi does not give medical advice.</Text>
    </ScrollView>
    </View>
  );
}
