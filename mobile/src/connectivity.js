// Is the app online? "Offline" means:
//   - the phone says it has no connection (NetInfo), OR
//   - the Saathi server cannot be reached (GET /health fails or takes more than 5 seconds).
// NetInfo alone is not enough: the phone can be on Wi-Fi while the server is switched off.
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { health } from "./api";
import { getQueue, getServerUrl } from "./storage";

const CHECK_EVERY_MS = 15000; // while offline, or while actions wait in the queue

let online = true; // we assume online until a check says otherwise
const listeners = new Set();

function setOnline(value) {
  if (value === online) return;
  online = value;
  console.warn("Saathi: connection is now " + (value ? "ONLINE" : "OFFLINE"));
  listeners.forEach((listener) => listener(value));
}

// Ask the server directly. True if /health answers within 5 seconds.
export async function isServerReachable() {
  return health(await getServerUrl());
}

// Check now: the phone's connection first, then the server. Several callers share one check.
let checking = null;
export function checkNow() {
  if (checking) return checking;
  checking = (async () => {
    try {
      const net = await NetInfo.fetch();
      if (net.isConnected === false) {
        setOnline(false);
        return false;
      }
    } catch (error) {
      // NetInfo did not answer: the server check below decides
    }
    const reachable = await isServerReachable();
    setOnline(reachable);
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

// Start watching (once, after login): the phone's connection changes, the app coming to the front,
// and a check every 15 seconds while offline or while there are actions waiting to be sent.
export function startConnectivity() {
  const stopNetInfo = NetInfo.addEventListener(() => {
    checkNow();
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") checkNow();
  });
  const timer = setInterval(async () => {
    try {
      if (!online || (await getQueue()).length > 0) checkNow();
    } catch (error) {
      // try again at the next tick
    }
  }, CHECK_EVERY_MS);
  checkNow();
  return () => {
    stopNetInfo();
    appState.remove();
    clearInterval(timer);
  };
}
