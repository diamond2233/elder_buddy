// Saathi phone app.
// A thin native shell: native login + native Profile, and the other tabs show our web screens.
// This file holds the providers, the navigation, and the "who is logged in" state.
import React, { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Text, useColorScheme, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { DarkTheme, DefaultTheme, NavigationContainer } from "@react-navigation/native";
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { me as fetchMe } from "./src/api";
import { DEFAULT_SERVER_URL } from "./src/config";
import * as storage from "./src/storage";
import { AppContext, DARK, LIGHT, useApp } from "./src/theme";
import LoginScreen, { BigButton } from "./src/screens/LoginScreen";
import ProfileScreen from "./src/screens/ProfileScreen";
import WebScreen from "./src/screens/WebScreen";

const Tab = createBottomTabNavigator();

// The tabs that show a web page. Caregivers get the extra Dashboard tab.
const WEB_TABS = [
  { name: "Dashboard", label: "Dashboard", path: "/app/dashboard.html", caregiverOnly: true },
  { name: "Today", label: "Today", path: "/app/today.html" },
  { name: "Medicines", label: "Medicines", path: "/app/medicines.html" },
  { name: "Assistant", label: "Ask Saathi", path: "/app/assistant.html" },
];

// The bottom tabs: text labels only, big touch targets, colours from our theme
function Tabs() {
  const { colors, me } = useApp();
  const insets = useSafeAreaInsets();
  const webTabs = WEB_TABS.filter((tab) => !tab.caregiverOnly || me.role === "caregiver");
  // Five tabs (caregiver) need slightly smaller labels than four (elder) to fit a small phone
  const labelSize = webTabs.length >= 4 ? 14 : 16;

  return (
    <Tab.Navigator
      screenOptions={{
        headerStyle: { backgroundColor: colors.card },
        headerTintColor: colors.text,
        headerTitleStyle: { fontSize: 22, fontWeight: "700" },
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.muted,
        tabBarStyle: { backgroundColor: colors.card, borderTopColor: colors.border, height: 64 + insets.bottom, paddingBottom: insets.bottom },
        tabBarItemStyle: { justifyContent: "center" },
        tabBarLabelStyle: { fontSize: labelSize, fontWeight: "700" },
        tabBarAllowFontScaling: false,
      }}
    >
      {webTabs.map((tab) => (
        <Tab.Screen
          key={tab.name}
          name={tab.name}
          component={WebScreen}
          initialParams={{ path: tab.path }}
          options={{ title: tab.label, tabBarLabel: tab.label }}
        />
      ))}
      <Tab.Screen name="Profile" component={ProfileScreen} options={{ title: "Profile", tabBarLabel: "Profile" }} />
    </Tab.Navigator>
  );
}

// Shown when we have a saved login but cannot reach the server
function OfflineScreen({ onRetry }) {
  const { colors, signOut } = useApp();
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: 24, justifyContent: "center", gap: 16 }}>
      <Text style={{ fontSize: 24, fontWeight: "700", color: colors.text, textAlign: "center" }}>Cannot reach Saathi. Check your internet.</Text>
      <BigButton label="Try again" onPress={onRetry} />
      <BigButton label="Log out" kind="secondary" onPress={signOut} />
    </View>
  );
}

// Decides which screen to show: loading, login, or the tabs
function Root({ status, boot }) {
  const { colors, resolvedTheme } = useApp();
  if (status === "loading") {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, alignItems: "center", justifyContent: "center", gap: 12 }}>
        <ActivityIndicator size="large" color={colors.accent} />
        <Text style={{ fontSize: 18, color: colors.muted }}>Loading...</Text>
      </View>
    );
  }
  if (status === "offline") return <OfflineScreen onRetry={boot} />;
  if (status === "loggedOut") return <LoginScreen />;

  // Make the navigation bars use our colours
  const base = resolvedTheme === "dark" ? DarkTheme : DefaultTheme;
  const navTheme = {
    ...base,
    colors: { ...base.colors, primary: colors.accent, background: colors.bg, card: colors.card, text: colors.text, border: colors.border, notification: colors.accent },
  };
  return (
    <NavigationContainer theme={navTheme}>
      <Tabs />
    </NavigationContainer>
  );
}

export default function App() {
  const systemScheme = useColorScheme();
  const [status, setStatus] = useState("loading"); // "loading", "offline", "loggedOut" or "ready"
  const [token, setToken] = useState(null);
  const [me, setMe] = useState(null);
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [themeMode, setThemeModeState] = useState("auto"); // "light", "dark" or "auto"

  // "Auto" follows the phone. The web screens always get the real choice ("light" or "dark").
  const resolvedTheme = themeMode === "auto" ? (systemScheme === "dark" ? "dark" : "light") : themeMode;
  const colors = resolvedTheme === "dark" ? DARK : LIGHT;

  // When the app opens: load saved settings, and check the saved login still works
  const boot = useCallback(async () => {
    setStatus("loading");
    const [savedUrl, savedMode, savedToken] = await Promise.all([storage.getServerUrl(), storage.getThemeMode(), storage.getToken()]);
    setServerUrl(savedUrl);
    setThemeModeState(savedMode);
    if (!savedToken) {
      setStatus("loggedOut");
      return;
    }
    try {
      const user = await fetchMe(savedToken);
      setToken(savedToken);
      setMe(user);
      setStatus("ready");
    } catch (error) {
      if (error.status === 401) {
        await storage.clearToken(); // the login ran out
        setStatus("loggedOut");
      } else {
        setToken(savedToken); // keep the login; the server just cannot be reached
        setStatus("offline");
      }
    }
  }, []);

  useEffect(() => {
    boot();
  }, [boot]);

  // Everything the screens can use (see useApp in src/theme.js)
  const value = {
    colors,
    resolvedTheme,
    themeMode,
    token,
    me,
    serverUrl,
    async signIn(newToken, user) {
      await storage.saveToken(newToken); // secure storage
      setToken(newToken);
      setMe(user);
      setStatus("ready");
    },
    async signOut() {
      await storage.clearToken();
      setToken(null);
      setMe(null);
      setStatus("loggedOut");
    },
    async changeServer(url) {
      setServerUrl(url);
      await storage.saveServerUrl(url);
    },
    async setThemeMode(mode) {
      setThemeModeState(mode);
      await storage.saveThemeMode(mode);
    },
  };

  return (
    <SafeAreaProvider>
      <AppContext.Provider value={value}>
        <StatusBar style={resolvedTheme === "dark" ? "light" : "dark"} />
        <Root status={status} boot={boot} />
      </AppContext.Provider>
    </SafeAreaProvider>
  );
}
