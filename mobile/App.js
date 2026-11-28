// Saathi phone app.
// A thin native shell: native login + native Profile, and the other tabs show our web screens.
// This file holds the providers, the navigation, and the "who is logged in" state.
// It also decides when to lock (caregivers) and when to refresh the dose reminders.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, BackHandler, Text, useColorScheme, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { DarkTheme, DefaultTheme, NavigationContainer, createNavigationContainerRef } from "@react-navigation/native";
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { me as fetchMe } from "./src/api";
import { DEFAULT_SERVER_URL, LOCK_AFTER_SECONDS } from "./src/config";
import * as notifications from "./src/notifications";
import * as storage from "./src/storage";
import { refreshAndSchedule } from "./src/sync";
import { AppContext, DARK, LIGHT, useApp } from "./src/theme";
import LockScreen from "./src/screens/LockScreen";
import LoginScreen, { BigButton } from "./src/screens/LoginScreen";
import ProfileScreen from "./src/screens/ProfileScreen";
import WebScreen from "./src/screens/WebScreen";

const Tab = createBottomTabNavigator();
const navigationRef = createNavigationContainerRef(); // lets us switch tabs from outside a screen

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

// Decides which screen to show: loading, login, lock, reminder question, or the tabs
function Root({ status, locked, showIntro, onIntroDone, boot, pendingTab }) {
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
  if (status === "loggedOut") return <LoginScreen />; // never locked here
  if (locked) return <LockScreen />; // nothing else is drawn until it is unlocked
  if (showIntro) return <notifications.ReminderIntro onDone={onIntroDone} />;

  // Make the navigation bars use our colours
  const base = resolvedTheme === "dark" ? DarkTheme : DefaultTheme;
  const navTheme = {
    ...base,
    colors: { ...base.colors, primary: colors.accent, background: colors.bg, card: colors.card, text: colors.text, border: colors.border, notification: colors.accent },
  };
  return (
    <NavigationContainer
      ref={navigationRef}
      theme={navTheme}
      onReady={() => {
        // The app was opened by tapping a reminder: go to Today
        if (pendingTab.current) {
          navigationRef.navigate(pendingTab.current);
          pendingTab.current = null;
        }
      }}
    >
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
  const [lockEnabled, setLockEnabledState] = useState(true); // the "Fingerprint lock" setting
  const [remindersEnabled, setRemindersEnabledState] = useState(true); // the "Dose reminders" setting
  const [locked, setLocked] = useState(false);
  const [showIntro, setShowIntro] = useState(false);
  const pendingTab = useRef(null); // a tab to open as soon as the tabs are on screen

  // "Auto" follows the phone. The web screens always get the real choice ("light" or "dark").
  const resolvedTheme = themeMode === "auto" ? (systemScheme === "dark" ? "dark" : "light") : themeMode;
  const colors = resolvedTheme === "dark" ? DARK : LIGHT;

  // The newest values, for code that runs later (app state changes, taps)
  const latest = useRef({});
  latest.current = { status, token, me, lockEnabled };

  // Only caregivers are ever locked, and only if the setting is on
  const needsLock = (user, enabled) => !!user && user.role === "caregiver" && enabled;

  // ---------- Start up ----------
  const boot = useCallback(async () => {
    setStatus("loading");
    const [savedUrl, savedMode, savedToken, savedLock, savedReminders] = await Promise.all([
      storage.getServerUrl(), storage.getThemeMode(), storage.getToken(), storage.getLockEnabled(), storage.getRemindersEnabled(),
    ]);
    setServerUrl(savedUrl);
    setThemeModeState(savedMode);
    setLockEnabledState(savedLock);
    setRemindersEnabledState(savedReminders);
    if (!savedToken) {
      setStatus("loggedOut");
      return;
    }
    try {
      const user = await fetchMe(savedToken);
      await storage.saveUserName(user.name);
      setToken(savedToken);
      setMe(user);
      setLocked(needsLock(user, savedLock)); // a saved login + caregiver: start locked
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

  // ---------- Log in / log out ----------
  async function signOut() {
    await storage.clearToken();
    await storage.clearCache(); // do not leave medicine data behind
    try {
      await notifications.cancelOurs(); // and no reminders for the next person
    } catch (error) {
      // reminders could not be cleared: nothing more we can do
    }
    setToken(null);
    setMe(null);
    setLocked(false);
    setStatus("loggedOut");
  }

  // ---------- Dose reminders ----------
  // Fetch fresh data and set the reminders again. Quietly does nothing if there is no internet.
  const refreshReminders = useCallback(async () => {
    const t = latest.current.token;
    if (!t) return null;
    const result = await refreshAndSchedule(t);
    if (result.status === 401) await signOut(); // the login ran out
    return result;
  }, []);

  // After login and after each start: set the reminders
  useEffect(() => {
    if (status === "ready") refreshReminders();
  }, [status]);

  // Ask for notification permission ONCE, with a friendly screen first (not while locked)
  useEffect(() => {
    if (status !== "ready" || locked || !remindersEnabled) return;
    (async () => {
      if (await storage.getIntroDone()) return;
      const permission = await notifications.getPermission();
      if (!permission.granted && permission.canAskAgain) setShowIntro(true);
    })();
  }, [status, locked, remindersEnabled]);

  // Tapping a reminder opens the Today tab
  useEffect(() => {
    function openToday() {
      if (navigationRef.isReady()) navigationRef.navigate("Today");
      else pendingTab.current = "Today"; // the tabs are not on screen yet (locked, or just starting)
    }
    notifications.openedByReminder().then((opened) => {
      if (opened) openToday();
    });
    return notifications.onReminderTap(openToday);
  }, []);

  // ---------- Lock again after a while in the background ----------
  useEffect(() => {
    let leftAt = null;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        leftAt = Date.now();
      } else if (state === "active") {
        const seconds = leftAt ? (Date.now() - leftAt) / 1000 : 0;
        leftAt = null;
        const now = latest.current;
        if (now.status !== "ready") return;
        if (seconds > LOCK_AFTER_SECONDS && needsLock(now.me, now.lockEnabled)) setLocked(true);
        refreshReminders(); // fresh data every time the app comes back
      }
    });
    return () => subscription.remove();
  }, []);

  // While locked, the Back button must not get past the lock screen
  useEffect(() => {
    if (!(status === "ready" && locked)) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => subscription.remove();
  }, [status, locked]);

  // Everything the screens can use (see useApp in src/theme.js)
  const value = {
    colors,
    resolvedTheme,
    themeMode,
    token,
    me,
    serverUrl,
    lockEnabled,
    remindersEnabled,
    refreshReminders,
    signOut,
    unlock: () => setLocked(false),
    async signIn(newToken, user) {
      await storage.saveToken(newToken); // secure storage
      await storage.saveUserName(user.name); // the name only, never the PIN
      setToken(newToken);
      setMe(user);
      setLocked(false); // they just typed their PIN, so no lock now
      setStatus("ready");
    },
    async changeServer(url) {
      setServerUrl(url);
      await storage.saveServerUrl(url);
    },
    async setThemeMode(mode) {
      setThemeModeState(mode);
      await storage.saveThemeMode(mode);
    },
    async setLockEnabled(on) {
      setLockEnabledState(on);
      await storage.saveLockEnabled(on);
    },
    // Switching reminders off removes them all; switching on sets them again
    async setRemindersEnabled(on) {
      setRemindersEnabledState(on);
      await storage.saveRemindersEnabled(on);
      if (!on) {
        try {
          await notifications.cancelOurs();
        } catch (error) {
          // ignore
        }
      } else {
        const permission = await notifications.getPermission();
        if (permission.granted || (permission.canAskAgain && (await notifications.askPermission()))) await refreshReminders();
      }
    },
  };

  return (
    <SafeAreaProvider>
      <AppContext.Provider value={value}>
        <StatusBar style={resolvedTheme === "dark" ? "light" : "dark"} />
        <Root
          status={status}
          locked={locked}
          showIntro={showIntro}
          onIntroDone={() => {
            setShowIntro(false);
            refreshReminders();
          }}
          boot={boot}
          pendingTab={pendingTab}
        />
      </AppContext.Provider>
    </SafeAreaProvider>
  );
}
