// The caregiver's lock screen. It covers the whole app until the fingerprint (or the PIN) is OK.
// Elders are never locked. The PIN is checked with the server and is never saved on the phone.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as LocalAuthentication from "expo-local-authentication";
import { login } from "../api";
import { getUserName } from "../storage";
import { useApp } from "../theme";
import { BigButton, Field } from "./LoginScreen";

// Can this phone do fingerprint? "ready", "no_hardware" or "not_enrolled" (no fingerprint saved)
export async function fingerprintStatus() {
  try {
    if (!(await LocalAuthentication.hasHardwareAsync())) return "no_hardware";
    if (!(await LocalAuthentication.isEnrolledAsync())) return "not_enrolled";
    return "ready";
  } catch (error) {
    return "no_hardware";
  }
}

const PROBLEM = {
  no_hardware: "This phone has no fingerprint reader.",
  not_enrolled: "No fingerprint is set up on this phone.",
};

export default function LockScreen() {
  const { colors, me, unlock, signOut } = useApp();
  const [mode, setMode] = useState("fingerprint"); // "fingerprint" or "pin"
  const [canUseFingerprint, setCanUseFingerprint] = useState(true);
  const [failures, setFailures] = useState(0);
  const [note, setNote] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const asking = useRef(false); // so the prompt is never opened twice at once

  const askFingerprint = useCallback(async () => {
    if (asking.current) return;
    asking.current = true;
    setNote("");
    try {
      const status = await fingerprintStatus();
      if (status !== "ready") {
        setCanUseFingerprint(false);
        setMode("pin");
        setNote(PROBLEM[status] + " Please use your PIN.");
        return;
      }
      // disableDeviceFallback: only the fingerprint counts here (the phone's own PIN does not)
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: "Unlock Saathi",
        cancelLabel: "Cancel",
        disableDeviceFallback: true,
      });
      if (result.success) {
        unlock();
        return;
      }
      setFailures((n) => n + 1);
      if (result.error === "lockout") {
        setMode("pin");
        setNote("Too many tries. Please use your PIN.");
      } else if (result.error === "user_cancel" || result.error === "system_cancel" || result.error === "app_cancel") {
        setNote("The fingerprint check was cancelled.");
      } else {
        setNote("That did not work. Please try again.");
      }
    } catch (error) {
      setCanUseFingerprint(false);
      setMode("pin");
      setNote("Fingerprint is not available. Please use your PIN.");
    } finally {
      asking.current = false;
    }
  }, []);

  // The fingerprint question opens by itself
  useEffect(() => {
    askFingerprint();
  }, []);

  // Failed 3 times: go to the PIN
  useEffect(() => {
    if (failures >= 3) setMode("pin");
  }, [failures]);

  async function unlockWithPin() {
    if (!pin) {
      setNote("Please type your PIN.");
      return;
    }
    setBusy(true);
    setNote("");
    try {
      const name = (await getUserName()) || me.name; // the saved user name; the PIN is not saved
      await login(name, pin); // the server says if the PIN is right
      unlock();
    } catch (error) {
      setNote(error.status === 401 ? "That PIN is not right. Please try again." : error.message);
      setPin("");
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ flex: 1, padding: 24, justifyContent: "center", gap: 16 }}>
        <Text accessibilityRole="header" style={{ fontSize: 32, fontWeight: "800", color: colors.text, textAlign: "center" }}>
          Saathi is locked
        </Text>
        <Text style={{ fontSize: 18, color: colors.muted, textAlign: "center" }}>
          {mode === "pin" ? "Type your PIN to open Saathi." : "Use your fingerprint to open Saathi."}
        </Text>

        {note ? (
          <Text
            accessibilityRole="alert"
            style={{ fontSize: 18, fontWeight: "600", color: colors.text, backgroundColor: colors.warnSoft, borderColor: colors.warn, borderWidth: 2, borderRadius: 12, padding: 12 }}
          >
            {note}
          </Text>
        ) : null}

        {mode === "pin" ? (
          <View>
            <Field label="Your PIN" value={pin} onChangeText={setPin} secureTextEntry keyboardType="number-pad" autoFocus />
            <BigButton label="Unlock" onPress={unlockWithPin} busy={busy} />
          </View>
        ) : (
          <BigButton label="Unlock with fingerprint" onPress={askFingerprint} />
        )}

        {mode === "pin" && canUseFingerprint ? (
          <BigButton
            label="Use fingerprint instead"
            kind="secondary"
            onPress={() => {
              setMode("fingerprint");
              askFingerprint();
            }}
          />
        ) : null}
        {mode === "fingerprint" && (failures > 0 || !canUseFingerprint) ? (
          <BigButton label="Use my PIN instead" kind="secondary" onPress={() => setMode("pin")} />
        ) : null}

        <BigButton label="Log out" kind="danger" onPress={signOut} />
      </View>
    </SafeAreaView>
  );
}
