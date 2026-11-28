// One generic screen that shows a web page from the Saathi server inside a WebView.
// The tab gives it a path like "/app/today.html". The web page does the real work.
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { useIsFocused } from "@react-navigation/native";
import { cleanServerUrl } from "../config";
import { useApp } from "../theme";
import { BigButton } from "./LoginScreen";

// Messages the web page can send us:
//   {type: "unauthorized"}          the login ran out
//   {type: "navigate", to: "today"} switch to another tab
//   {type: "data_changed"}          a dose or medicine was changed (so reminders must be set again)
const TABS = { dashboard: "Dashboard", today: "Today", medicines: "Medicines", assistant: "Assistant" };

export default function WebScreen({ route, navigation }) {
  const { path } = route.params;
  const { colors, resolvedTheme, serverUrl, token, signOut, refreshReminders } = useApp();
  const base = cleanServerUrl(serverUrl);
  const webRef = useRef(null);
  const [failed, setFailed] = useState(false); // did the page fail to load?
  const [attempt, setAttempt] = useState(0); // changing this starts a fresh WebView
  const [refreshing, setRefreshing] = useState(false); // pull-to-refresh spinner (Android)
  const [atTop, setAtTop] = useState(true); // is the page scrolled to the top?
  const focused = useIsFocused();
  const wasAway = useRef(false);

  // Reload the page each time this tab comes back into view, so the data is fresh
  useEffect(() => {
    if (!focused) {
      wasAway.current = true;
    } else if (wasAway.current) {
      wasAway.current = false;
      if (failed) tryAgain();
      else if (webRef.current) webRef.current.reload();
    }
  }, [focused]);

  function tryAgain() {
    setFailed(false);
    setAttempt(attempt + 1);
  }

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

  if (failed) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, padding: 24, justifyContent: "center", gap: 20 }}>
        <Text style={{ fontSize: 24, fontWeight: "700", color: colors.text, textAlign: "center" }}>Cannot reach Saathi. Check your internet.</Text>
        <BigButton label="Try again" onPress={tryAgain} />
      </View>
    );
  }

  const webView = (
    <WebView
      key={attempt + resolvedTheme + token}
      ref={webRef}
      source={{ uri: base + path + "?embed=1" }}
      style={{ flex: 1, backgroundColor: colors.bg }}
      injectedJavaScriptBeforeContentLoaded={beforeLoad}
      injectedJavaScript={afterLoad}
      onMessage={onMessage}
      onError={() => {
        setRefreshing(false);
        setFailed(true);
      }}
      onHttpError={(event) => {
        if (event.nativeEvent.statusCode >= 400) {
          setRefreshing(false);
          setFailed(true);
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
