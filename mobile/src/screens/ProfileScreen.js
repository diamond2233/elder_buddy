// The native Profile screen: who you are, theme, server address, log out.
// Each setting is one big tappable row.
import React, { useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import { cleanServerUrl } from "../config";
import { useApp } from "../theme";
import { BigButton, ServerAddress } from "./LoginScreen";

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

export default function ProfileScreen() {
  const { colors, me, themeMode, setThemeMode, serverUrl, changeServer, signOut } = useApp();
  const [open, setOpen] = useState(null); // which row is open: "theme", "server" or nothing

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
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
      <View style={{ backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 20 }}>
        <Text style={{ fontSize: 28, fontWeight: "800", color: colors.text }}>{me.name}</Text>
        <Text style={{ fontSize: 18, color: colors.muted }}>{(me.role === "caregiver" ? "Caregiver" : "Elder") + " · " + me.household}</Text>
      </View>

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
  );
}
