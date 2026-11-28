// Saathi phone app.
// A thin native shell: native login + native Profile, and the other tabs show our web screens.
// This file holds the providers, the navigation, and the "who is logged in" state.
// It also decides when to lock (caregivers), when to refresh the dose reminders,
// and when to send the actions that were saved while offline.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, BackHandler, Text, useColorScheme, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { Ionicons } from "@expo/vector-icons";
import { DarkTheme, DefaultTheme, NavigationContainer, createNavigationContainerRef } from "@react-navigation/native";
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { me as fetchMe } from "./src/api";
import { startAlertPolling } from "./src/alerts";
import * as connectivity from "./src/connectivity";
import { DEFAULT_SERVER_URL, LOCK_AFTER_SECONDS } from "./src/config";
import * as notifications from "./src/notifications";
import * as storage from "./src/storage";
import { refreshAndSchedule, syncQueue } from "./src/sync";
import { AppContext, DARK, LIGHT, useApp } from "./src/theme";
import LockScreen from "./src/screens/LockScreen";
import LoginScreen, { BigButton } from "./src/screens/LoginScreen";
import ProfileScreen from "./src/screens/ProfileScreen";
import WebScreen from "./src/screens/WebScreen";

const Tab = createBottomTabNavigator();
const navigationRef = createNavigationContainerRef(); // lets us switch tabs from outside a screen

// The tabs that show a web page. "title" is the full name (screen header); "label" is the short tab text.
// Caregivers get the extra Dashboard tab ("Home").
const WEB_TABS = [
  { name: "Dashboard", title: "Dashboard", label: "Home", icon: "home", kind: "dashboard", path: "/app/dashboard.html", caregiverOnly: true },
  { name: "Today", title: "Today", label: "Today", icon: "today", kind: "today", path: "/app/today.html" },
  { name: "Medicines", title: "Medicines", label: "Meds", icon: "medkit", kind: "medicines", path: "/app/medicines.html" },
  { name: "Assistant", title: "Ask Saathi", label: "Ask", icon: "chatbubble-ellipses", kind: "assistant", path: "/app/assistant.html" },
];

// A tab icon from Ionicons (always shown together with a text label)
function tabIcon(name) {
  return ({ color, focused }) => <Ionicons name={focused ? name : name + "-outline"} size={26} color={color} />;
}

// The bottom tabs: icon + short text label, big touch targets, colours from our theme
function Tabs({ pendingTab }) {
  const { colors, me, alertCount } = useApp();
  const insets = useSafeAreaInsets();
  const webTabs = WEB_TABS.filter((tab) => !tab.caregiverOnly || me.role === "caregiver");
  // If the app was opened by a reminder, start on that tab
  const start = pendingTab.current && webTabs.some((tab) => tab.name === pendingTab.current) ? pendingTab.current : undefined;

  return (
    <Tab.Navigator
      initialRouteName={start}
      // Every time a tab is opened, check the connection right away (not only on the 10 second heartbeat)
      screenListeners={{
        focus: () => {
          connectivity.checkNow();
        },
      }}
      screenOptions={{
        headerStyle: { backgroundColor: colors.card },
        headerTintColor: colors.text,
        headerTitleStyle: { fontSize: 22, fontWeight: "700" },
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.muted,
        tabBarStyle: { backgroundColor: colors.card, borderTopColor: colors.border, height: 68 + insets.bottom, paddingBottom: insets.bottom + 4, paddingTop: 6 },
        tabBarItemStyle: { justifyContent: "center" },
        tabBarLabelStyle: { fontSize: 15, fontWeight: "700" },
        tabBarAllowFontScaling: false,
      }}
    >
      {webTabs.map((tab) => (
        <Tab.Screen
          key={tab.name}
          name={tab.name}
          component={WebScreen}
          initialParams={{ path: tab.path, kind: tab.kind }}
          options={{
            title: tab.title,
            tabBarLabel: tab.label,
            tabBarIcon: tabIcon(tab.icon),
            // the number of alerts, as a small badge on the Home tab (caregivers only)
            tabBarBadge: tab.kind === "dashboard" && alertCount > 0 ? alertCount : undefined,
          }}
        />
      ))}
      <Tab.Screen name="Profile" component={ProfileScreen} options={{ title: "Profile", tabBarLabel: "Profile", tabBarIcon: tabIcon("person") }} />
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

// A short message at the top, like "Synced 2 changes"
function Toast({ text }) {
  const { colors } = useApp();
  const insets = useSafeAreaInsets();
  if (!text) return null;
  return (
    <View pointerEvents="none" style={{ position: "absolute", top: insets.top + 8, left: 16, right: 16 }}>
      <Text
        accessibilityLiveRegion="polite"
        style={{ fontSize: 18, fontWeight: "700", textAlign: "center", color: colors.accentText, backgroundColor: colors.accent, borderRadius: 14, padding: 14, overflow: "hidden" }}
      >
        {text}
      </Text>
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
        console.warn("Saathi: the tabs are ready" + (pendingTab.current ? " (a reminder was waiting: " + pendingTab.current + ")" : ""));
        // The app was opened by tapping a reminder (or the lock was showing): go to Today now
        if (pendingTab.current) {
          try {
            navigationRef.navigate(pendingTab.current);
            console.warn("Saathi: opened the " + pendingTab.current + " tab");
          } catch (error) {
            console.warn("Saathi: could not open the " + pendingTab.current + " tab:", error && error.message);
          }
          pendingTab.current = null;
        }
      }}
    >
      <Tabs pendingTab={pendingTab} />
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
  const [toast, setToast] = useState(""); // a short message like "Synced 2 changes"
  const [syncVersion, setSyncVersion] = useState(0); // goes up after offline changes were sent, so web pages reload
  const [alertCount, setAlertCount] = useState(0); // how many caregiver alerts there are (badge on the Home tab)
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
    await storage.clearCache(); // do not leave medicine data behind (the waiting actions stay)
    await storage.clearSeenAlerts();
    setAlertCount(0);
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

  // ---------- Offline actions ----------
  // Send the Taken / Skip actions saved while offline. Safe to call any time: it never runs twice at once.
  const sendQueue = useCallback(async () => {
    const t = latest.current.token;
    if (!t) return;
    try {
      const result = await syncQueue(t);
      if (result.stoppedBy === 401) {
        await signOut(); // log in again; the waiting actions are kept
      } else if (result.sent > 0) {
        setToast("Synced " + result.sent + (result.sent === 1 ? " change" : " changes"));
        setSyncVersion((v) => v + 1); // web screens reload with the new data
        setTimeout(() => setToast(""), 4000);
      }
    } catch (error) {
      console.warn("Saathi: could not send the waiting actions:", error && error.message);
    }
  }, []);

  // After login and after each start: set the reminders, send waiting actions, watch the connection
  useEffect(() => {
    if (status !== "ready") return;
    refreshReminders();
    sendQueue();
    const stopWatching = connectivity.startConnectivity();
    // The connection came back: send what is waiting
    const stopListening = connectivity.subscribe((online) => {
      if (online) sendQueue();
    });
    return () => {
      stopWatching();
      stopListening();
    };
  }, [status]);

  // ---------- Caregiver alerts ----------
  // Only for caregivers, only while the app is open and online: ask for alerts every 30 seconds,
  // show a notification for each new one, and show the number on the Home tab.
  // It stops when the app goes to the background, and when you log out (this effect ends).
  const isCaregiver = status === "ready" && !!me && me.role === "caregiver";
  useEffect(() => {
    if (!isCaregiver) return;
    return startAlertPolling({
      getToken: () => latest.current.token,
      isOnline: connectivity.isOnline,
      onCount: setAlertCount,
      onUnauthorized: () => signOut(),
    });
  }, [isCaregiver]);

  // Ask for notification permission ONCE, with a friendly screen first (not while locked)
  useEffect(() => {
    if (status !== "ready" || locked || !remindersEnabled) return;
    (async () => {
      if (await storage.getIntroDone()) return;
      const permission = await notifications.getPermission();
      if (!permission.granted && permission.canAskAgain) setShowIntro(true);
    })();
  }, [status, locked, remindersEnabled]);

  // ---------- Tapping a reminder opens the Today tab ----------
  // Three ways in: tapped while the app runs, the app was closed and opened by the tap,
  // and the app came back to the front. If the tabs are not on screen yet (the lock is showing,
  // or the app is starting), we remember it and Tabs/onReady go to Today.
  const goToToday = useCallback((why) => {
    console.warn("Saathi: opening Today because: " + why);
    if (navigationRef.isReady()) {
      navigationRef.navigate("Today");
      console.warn("Saathi: opened the Today tab");
    } else {
      pendingTab.current = "Today";
      console.warn("Saathi: the tabs are not ready yet. Will open Today as soon as they are.");
    }
  }, []);

  useEffect(() => {
    console.warn("Saathi: setting up reminder taps (this should print once per app start)");
    const stop = notifications.onReminderTap(() => goToToday("a reminder was tapped"));
    notifications.openedByReminder().then((opened) => {
      console.warn("Saathi: was the app opened by a reminder? " + opened);
      if (opened) goToToday("the app was opened by a reminder");
    });
    return stop;
  }, []);

  // ---------- When the app goes to the background and comes back ----------
  useEffect(() => {
    let leftAt = null;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        leftAt = Date.now();
      } else if (state === "active") {
        const seconds = leftAt ? (Date.now() - leftAt) / 1000 : 0;
        leftAt = null;
        const now = latest.current;
        notifications.openedByReminder().then((opened) => {
          if (opened) goToToday("the app came to the front from a reminder");
        });
        if (now.status !== "ready") return;
        // Caregivers: lock again if we were away for a while
        if (seconds > LOCK_AFTER_SECONDS && needsLock(now.me, now.lockEnabled)) setLocked(true);
        refreshReminders(); // fresh data every time the app comes back
        sendQueue(); // and send what was saved offline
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
    syncVersion,
    alertCount,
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
        <Toast text={toast} />
      </AppContext.Provider>
    </SafeAreaProvider>
  );
}
