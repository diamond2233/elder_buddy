// Is the app online? Decided by a HEARTBEAT, not by guessing:
//   - While the app is open (foreground) and logged in, GET /health runs every 10 seconds (4 second limit).
//   - 2 failed checks in a row = OFFLINE (so one slow reply does not flip the screen).
//   - 1 good check = ONLINE again.
//   - Faster signals: the phone says it has no connection, or a web page fails to load (markOffline).
// NetInfo alone is not enough: the phone can be on Wi-Fi while the server is switched off.
// Every change is logged with a "Saathi:" line, so you can watch it in the Metro terminal.
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { FAILS_BEFORE_OFFLINE, HEALTH_TIMEOUT_MS, HEARTBEAT_EVERY_MS } from "./config";
import { health } from "./api";
import { getServerUrl } from "./storage";

// The numbers can be changed in tests (see configure)
const settings = { everyMs: HEARTBEAT_EVERY_MS, timeoutMs: HEALTH_TIMEOUT_MS, failsBeforeOffline: FAILS_BEFORE_OFFLINE };
export function configure(changes) {
  Object.assign(settings, changes);
}

let online = true; // we assume online until the checks say otherwise
let failures = 0; // failed checks in a row
const listeners = new Set();

function setOnline(value, reason) {
  if (value === online) return;
  online = value;
  console.warn("Saathi: connection " + (value ? "is back ONLINE" : "is now OFFLINE") + " (" + reason + ")");
  listeners.forEach((listener) => listener(value));
}

// One health check result: this is where the "2 fails = offline, 1 success = online" rule lives
function record(ok, reason) {
  if (ok) {
    failures = 0;
    setOnline(true, reason);
    return;
  }
  failures += 1;
  console.warn("Saathi: server check failed (" + failures + " of " + settings.failsBeforeOffline + "): " + reason);
  if (failures >= settings.failsBeforeOffline) setOnline(false, reason);
}

// Something clearly says "the server cannot be reached" (a page failed to load, no connection...):
// go offline at once. A single good check brings us back.
export function markOffline(reason) {
  failures = settings.failsBeforeOffline;
  setOnline(false, reason);
}

// Ask the server directly. True if /health answers in time.
export async function isServerReachable() {
  return health(await getServerUrl(), settings.timeoutMs);
}

// Check now. Several callers at the same moment share one check.
let checking = null;
export function checkNow() {
  if (checking) return checking;
  checking = (async () => {
    try {
      const net = await NetInfo.fetch();
      if (net.isConnected === false) {
        markOffline("the phone has no connection");
        return false;
      }
    } catch (error) {
      // NetInfo did not answer: the server check below decides
    }
    const reachable = await isServerReachable();
    record(reachable, reachable ? "the server answered" : "the server did not answer in " + settings.timeoutMs / 1000 + " seconds");
    return reachable;
  })().finally(() => {
    checking = null;
  });
  return checking;
}

export function isOnline() {
  return online;
}

// Call back whenever online/offline changes. Returns a function that stops listening.
export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// For screens: true or false, and the screen redraws when it changes
export function useOnline() {
  const [value, setValue] = useState(online);
  useEffect(() => {
    setValue(online);
    return subscribe(setValue);
  }, []);
  return value;
}

// Start the heartbeat (once, after login). It runs only while the app is in the foreground:
// it stops when the app goes to the background and starts again (with an immediate check) when it comes back.
export function startConnectivity() {
  let timer = null;

  function startBeating() {
    if (timer) return;
    console.warn("Saathi: connection heartbeat started");
    checkNow(); // right away, then every few seconds
    timer = setInterval(checkNow, settings.everyMs);
  }
  function stopBeating() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    console.warn("Saathi: connection heartbeat stopped (app in the background)");
  }

  const stopNetInfo = NetInfo.addEventListener(() => {
    checkNow();
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") startBeating();
    else stopBeating();
  });
  if (AppState.currentState === "active") startBeating();

  return () => {
    stopNetInfo();
    appState.remove();
    stopBeating();
  };
}
