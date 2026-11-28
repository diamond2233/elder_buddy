// One generic screen that shows a web page from the Saathi server inside a WebView.
// The tab gives it a path like "/app/today.html" and a "kind". The web page does the real work.
// When the app is offline (or the page cannot load) it shows a native screen instead.
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { useIsFocused } from "@react-navigation/native";
import { checkNow, useOnline } from "../connectivity";
import { cleanServerUrl } from "../config";
import * as speech from "../speech";
import { useApp } from "../theme";
import { NeedsConnection, OfflineMedicines, OfflineToday } from "./OfflineTodayScreen";

// Messages the web page can send us:
//   {type: "unauthorized"}          the login ran out
//   {type: "navigate", to: "today"} switch to another tab
//   {type: "data_changed"}          a dose or medicine was changed (so reminders must be set again)
//   {type: "speak", text: "..."}    read this aloud (tap again to stop)
const TABS = { dashboard: "Dashboard", today: "Today", medicines: "Medicines", assistant: "Assistant" };

export default function WebScreen({ route, navigation }) {
  const { path, kind } = route.params;
  const { colors, resolvedTheme, serverUrl, token, signOut, refreshReminders, syncVersion } = useApp();
  const online = useOnline();
  const base = cleanServerUrl(serverUrl);
  const webRef = useRef(null);
  const [failed, setFailed] = useState(false); // did the page fail to load?
  const [attempt, setAttempt] = useState(0); // changing this starts a fresh WebView
  const [refreshing, setRefreshing] = useState(false); // pull-to-refresh spinner (Android)
  const [atTop, setAtTop] = useState(true); // is the page scrolled to the top?
  const focused = useIsFocused();
  const wasAway = useRef(false);

  function tryAgain() {
    setFailed(false);
    setAttempt(attempt + 1);
  }

  // Reload the page each time this tab comes back into view, so the data is fresh
  useEffect(() => {
    if (!focused) {
      wasAway.current = true;
      speech.stop(); // reading aloud stops when you leave the screen
    } else if (wasAway.current) {
      wasAway.current = false;
      if (failed) tryAgain();
      else if (webRef.current) webRef.current.reload();
    }
  }, [focused]);

  useEffect(() => () => speech.stop(), []);

  // The connection came back: try the page again
  useEffect(() => {
    if (online && failed) tryAgain();
  }, [online]);

  // Runs BEFORE the page loads: give the page our login token and theme,
  // using the same keys the web code (backend/web/js/common.js) reads.
  // If the token changed, forget the web page's cached "who am I".
  const token_js = JSON.stringify(token);
  const theme_js = JSON.stringify(resolvedTheme);
  const beforeLoad = `
    (function () {
      try {
        if (localStorage.getItem('saathi_token') !== ${token_js}) sessionStorage.removeItem('saathi_me');
        localStorage.setItem('saathi_token', ${token_js});
        localStorage.setItem('saathi_theme', ${theme_js});
      } catch (e) {}
    })();
    true;
  `;
  // Runs AFTER the page loads: use the page's own hook as a back-up for the theme
  const afterLoad = `
    try { if (window.Saathi) window.Saathi.setTheme(${theme_js}); } catch (e) {}
    true;
  `;

  // Messages from the web page
  function onMessage(event) {
    let message;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch (e) {
      return; // not ours
    }
    if (message.type === "unauthorized") {
      signOut(); // the login ran out: go back to the login screen
    } else if (message.type === "data_changed") {
      refreshReminders(); // a dose or medicine changed: set the reminders again
    } else if (message.type === "speak") {
      speech.toggle(String(message.text || "")); // read aloud, or stop if already reading
    } else if (message.type === "navigate" && TABS[message.to]) {
      const wanted = TABS[message.to];
      if (navigation.getState().routeNames.includes(wanted)) navigation.navigate(wanted); // elders have no Dashboard
    }
  }

  // Only pages from our own server may open. Everything else is blocked.
  function allowed(request) {
    const url = request.url;
    return url === "about:blank" || url === base || url.startsWith(base + "/") || url.startsWith(base + "?");
  }

  // Offline, or the page could not load: show the native screen for this tab
  if (!online || failed) {
    // "Check connection": test the connection now, and if it is back, load the page again
    const retry = async () => {
      if (await checkNow()) tryAgain();
    };
    if (kind === "today") return <OfflineToday retry={retry} />;
    if (kind === "medicines") return <OfflineMedicines retry={retry} />;
    return <NeedsConnection navigation={navigation} retry={retry} />;
  }

  const webView = (
    <WebView
      key={attempt + resolvedTheme + token + syncVersion}
      ref={webRef}
      source={{ uri: base + path + "?embed=1" }}
      style={{ flex: 1, backgroundColor: colors.bg }}
      injectedJavaScriptBeforeContentLoaded={beforeLoad}
      injectedJavaScript={afterLoad}
      onMessage={onMessage}
      onError={() => {
        setRefreshing(false);
        setFailed(true);
        checkNow(); // is the whole connection down?
      }}
      onHttpError={(event) => {
        if (event.nativeEvent.statusCode >= 400) {
          setRefreshing(false);
          setFailed(true);
          checkNow();
        }
      }}
      onLoadEnd={() => setRefreshing(false)}
      onScroll={(event) => setAtTop(event.nativeEvent.contentOffset.y <= 0)}
      onShouldStartLoadWithRequest={allowed}
      pullToRefreshEnabled={Platform.OS === "ios"} // built in on iPhone only; Android is done below
      nestedScrollEnabled
      javaScriptEnabled
      domStorageEnabled
      startInLoadingState
      renderLoading={() => (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg, alignItems: "center", justifyContent: "center", gap: 12 }]}>
          <ActivityIndicator size="large" color={colors.accent} />
          <Text style={{ fontSize: 18, color: colors.muted }}>Loading...</Text>
        </View>
      )}
    />
  );

  if (Platform.OS !== "android") return webView;

  // Android: the WebView has no pull-to-refresh of its own, so we wrap it in a ScrollView
  // with a refresh control. It is only switched on while the page is scrolled to the very top.
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ flex: 1 }}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          enabled={atTop}
          onRefresh={() => {
            setRefreshing(true);
            if (webRef.current) webRef.current.reload();
          }}
          colors={[colors.accent]}
          progressBackgroundColor={colors.card}
        />
      }
    >
      {webView}
    </ScrollView>
  );
}
