// The native login screen. It also holds two small pieces the Profile screen reuses:
// BigButton (every button in the app) and ServerAddress (the "Test connection" box).
import React, { useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { health, login, me, register } from "../api";
import { cleanServerUrl } from "../config";
import { useApp } from "../theme";

// A big button: at least 56 high and full width. kind = "primary" | "secondary" | "danger"
export function BigButton({ label, onPress, kind = "primary", disabled = false, busy = false }) {
  const { colors } = useApp();
  const off = disabled || busy;
  const color = kind === "danger" ? colors.danger : colors.accent;
  const filled = kind === "primary";
  return (
    <Pressable
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: off }}
      style={({ pressed }) => ({
        minHeight: 56,
        width: "100%",
        borderRadius: 14,
        borderWidth: 2,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: 20,
        backgroundColor: off ? colors.border : filled ? colors.accent : "transparent",
        borderColor: off ? colors.border : color,
        opacity: pressed ? 0.85 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator color={colors.muted} />
      ) : (
        <Text style={{ fontSize: 18, fontWeight: "700", color: off ? colors.muted : filled ? colors.accentText : color }}>{label}</Text>
      )}
    </Pressable>
  );
}

// A text field with a label above it (every field has a visible label)
export function Field({ label, hint, ...inputProps }) {
  const { colors } = useApp();
  return (
    <View style={{ marginBottom: 16 }}>
      <Text style={{ fontSize: 18, fontWeight: "600", color: colors.text, marginBottom: 6 }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={colors.muted}
        style={{
          minHeight: 56,
          fontSize: 18,
          paddingHorizontal: 14,
          color: colors.text,
          backgroundColor: colors.card,
          borderWidth: 2,
          borderColor: colors.muted,
          borderRadius: 12,
        }}
        {...inputProps}
      />
      {hint ? <Text style={{ fontSize: 16, color: colors.muted, marginTop: 6 }}>{hint}</Text> : null}
    </View>
  );
}

// A plain error message (big text, with a red border). Shows nothing if there is no message.
function ErrorBox({ message }) {
  const { colors } = useApp();
  if (!message) return null;
  return (
    <Text
      accessibilityRole="alert"
      style={{ fontSize: 18, fontWeight: "600", color: colors.danger, backgroundColor: colors.dangerSoft, borderColor: colors.danger, borderWidth: 2, borderRadius: 12, padding: 12, marginBottom: 16 }}
    >
      {message}
    </Text>
  );
}

// Type the server address and test it.
// Without saveLabel (login): the address is saved as you type.
// With saveLabel (profile): a separate Save button saves it.
export function ServerAddress({ onSave, saveLabel }) {
  const { colors, serverUrl } = useApp();
  const [text, setText] = useState(serverUrl);
  const [result, setResult] = useState(null); // null, true or false
  const [testing, setTesting] = useState(false);

  async function test() {
    const url = cleanServerUrl(text);
    setText(url);
    setResult(null);
    setTesting(true);
    const ok = await health(url);
    setTesting(false);
    setResult(ok);
    if (!saveLabel) onSave(url);
  }

  return (
    <View>
      <Field
        label="Server address"
        hint="Example: http://192.168.1.10:8000 (your computer's address)"
        value={text}
        onChangeText={(value) => {
          setText(value);
          setResult(null);
          if (!saveLabel) onSave(value.trim()); // keep what was typed, so you never edit code
        }}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
      />
      {result !== null ? (
        <Text
          accessibilityLiveRegion="polite"
          style={{ fontSize: 18, fontWeight: "700", marginBottom: 12, color: result ? colors.accent : colors.danger }}
        >
          {result ? "✓ Connected" : "✕ Cannot reach the server"}
        </Text>
      ) : null}
      <View style={{ gap: 12 }}>
        <BigButton label="Test connection" kind="secondary" onPress={test} busy={testing} />
        {saveLabel ? <BigButton label={saveLabel} onPress={() => onSave(cleanServerUrl(text))} /> : null}
      </View>
    </View>
  );
}

export default function LoginScreen() {
  const { colors, signIn, changeServer } = useApp();
  const [name, setName] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showServer, setShowServer] = useState(false);

  // The sign-up form ("New family? Create account")
  const [signingUp, setSigningUp] = useState(false);
  const [family, setFamily] = useState("");
  const [newName, setNewName] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [signUpError, setSignUpError] = useState("");
  const [signUpBusy, setSignUpBusy] = useState(false);

  async function doRegister() {
    setSignUpError("");
    // Check the form here first, with plain messages. The server checks again.
    const familyName = family.trim();
    const userName = newName.trim();
    if (familyName.length < 2) return setSignUpError("Please type your family name (at least 2 letters).");
    if (userName.length < 2 || userName.length > 30) return setSignUpError("Your name must be 2 to 30 letters.");
    if (!/^[0-9]{4}$/.test(newPin)) return setSignUpError("The PIN must be exactly 4 digits.");
    if (newPin !== confirmPin) return setSignUpError("The two PINs do not match.");
    setSignUpBusy(true);
    try {
      const token = await register(familyName, userName, newPin); // makes the family and logs in
      const user = await me(token);
      await signIn(token, user); // the PIN is not saved, only the token (in secure storage)
    } catch (e) {
      setSignUpError(e.message);
      setSignUpBusy(false);
    }
  }

  async function doLogin() {
    setError("");
    if (!name.trim() || !pin) {
      setError("Please type your name and your PIN.");
      return;
    }
    setBusy(true);
    try {
      const token = await login(name.trim(), pin);
      const user = await me(token);
      await signIn(token, user); // saves the token securely and opens the tabs
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView contentContainerStyle={{ padding: 20, flexGrow: 1, justifyContent: "center" }} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={{ fontSize: 34, fontWeight: "800", color: colors.text, textAlign: "center" }}>
            Saathi
          </Text>
          <Text style={{ fontSize: 18, color: colors.muted, textAlign: "center", marginBottom: 24 }}>Your medicine companion</Text>

          {signingUp ? (
            <View style={{ backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 20 }}>
              <Text accessibilityRole="header" style={{ fontSize: 24, fontWeight: "700", color: colors.text, marginBottom: 4 }}>
                Create your family account
              </Text>
              <Text style={{ fontSize: 18, color: colors.muted, marginBottom: 16 }}>You will be the caregiver. The family starts empty.</Text>
              <Field label="Family name" value={family} onChangeText={setFamily} autoCapitalize="words" autoCorrect={false} />
              <Field label="Your name" hint="This is the name you will log in with." value={newName} onChangeText={setNewName} autoCapitalize="words" autoCorrect={false} />
              <Field label="4-digit PIN" value={newPin} onChangeText={setNewPin} secureTextEntry keyboardType="number-pad" maxLength={4} />
              <Field label="Confirm PIN" value={confirmPin} onChangeText={setConfirmPin} secureTextEntry keyboardType="number-pad" maxLength={4} />
              <ErrorBox message={signUpError} />
              <View style={{ gap: 12 }}>
                <BigButton label="Create account" onPress={doRegister} busy={signUpBusy} />
                <BigButton label="Back to log in" kind="secondary" onPress={() => { setSignUpError(""); setSigningUp(false); }} />
              </View>
            </View>
          ) : (
            <View style={{ backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 20 }}>
              <Field label="Your name" value={name} onChangeText={setName} autoCapitalize="words" autoCorrect={false} />
              <Field label="Your PIN" value={pin} onChangeText={setPin} secureTextEntry keyboardType="number-pad" />
              <ErrorBox message={error} />
              <View style={{ gap: 12 }}>
                <BigButton label="Log in" onPress={doLogin} busy={busy} />
                <BigButton label="New family? Create account" kind="secondary" onPress={() => { setError(""); setSigningUp(true); }} />
              </View>
            </View>
          )}

          <Pressable
            onPress={() => setShowServer(!showServer)}
            accessibilityRole="button"
            accessibilityLabel="Server address"
            style={{ minHeight: 56, alignItems: "center", justifyContent: "center", marginTop: 8 }}
          >
            <Text style={{ fontSize: 18, fontWeight: "600", color: colors.accent, textDecorationLine: "underline" }}>
              {showServer ? "Hide server address" : "Server address"}
            </Text>
          </Pressable>
          {showServer ? (
            <View style={{ backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 20 }}>
              <ServerAddress onSave={changeServer} />
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
