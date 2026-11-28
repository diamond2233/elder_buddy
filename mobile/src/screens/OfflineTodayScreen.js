// The screens shown when there is no connection (or a web screen cannot load):
//   OfflineToday     - today's doses from the saved copy, with Taken / Skip and Read aloud
//   OfflineMedicines - the saved medicines, read-only
//   NeedsConnection  - for Dashboard and Ask Saathi
// The saved copy is made by sync.js every time the app talks to the server.
import React, { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { useOnline } from "../connectivity";
import * as speech from "../speech";
import * as storage from "../storage";
import { queueLength, recordOfflineAction } from "../sync";
import { useApp } from "../theme";
import { BigButton } from "./LoginScreen";

// ---------- Small helpers ----------

// "08:00" -> "8:00 AM"
function formatTime(hhmm) {
  const parts = String(hhmm).split(":");
  let hour = parseInt(parts[0], 10);
  const suffix = hour >= 12 ? "PM" : "AM";
  hour = hour % 12 || 12;
  return hour + ":" + parts[1] + " " + suffix;
}

// When the saved copy was made, like "9:05 AM"
function clockTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function isToday(iso) {
  const a = new Date(iso);
  const b = new Date();
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

// A waiting dose more than 30 minutes late counts as missed (the same rule as the server)
function shownStatus(dose, now) {
  if (dose.status !== "pending") return dose.status;
  const parts = dose.time.split(":");
  const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(parts[0]), Number(parts[1]));
  return now - due > 30 * 60 * 1000 ? "missed" : "pending";
}

const STATUS_WORDS = { taken: "taken", skipped: "skipped", missed: "missed", pending: "not taken yet" };

// What "Read aloud" says: how many doses, then each one (built from the data, not from the screen)
function speechText(doses, now) {
  if (!doses.length) return "You have no medicines today.";
  const parts = ["You have " + doses.length + (doses.length === 1 ? " medicine" : " medicines") + " today."];
  doses.forEach((d) => {
    const name = [d.medicine_name, d.strength].filter(Boolean).join(" ");
    parts.push(formatTime(d.time) + ", " + name + "." + (d.with_food ? " Take with food." : "") + " Status: " + STATUS_WORDS[shownStatus(d, now)] + ".");
  });
  return parts.join(" ");
}

// ---------- Small pieces ----------

function Card({ children, soft }) {
  const { colors } = useApp();
  return (
    <View style={{ backgroundColor: soft ? colors.bg : colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 20 }}>{children}</View>
  );
}

// A word with a symbol (never colour alone)
function Badge({ label, tone }) {
  const { colors } = useApp();
  const tones = {
    ok: [colors.accent, colors.accentSoft],
    bad: [colors.danger, colors.dangerSoft],
    warn: [colors.warn, colors.warnSoft],
    plain: [colors.muted, "transparent"],
  };
  const [color, background] = tones[tone];
  return (
    <Text style={{ alignSelf: "flex-start", fontSize: 16, fontWeight: "700", color: color, backgroundColor: background, borderColor: color, borderWidth: 2, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 2, overflow: "hidden" }}>
      {label}
    </Text>
  );
}

function StatusBadge({ status }) {
  const map = {
    taken: ["✓ Taken", "ok"],
    missed: ["! Missed", "bad"],
    skipped: ["– Skipped", "plain"],
    pending: ["○ Pending", "warn"],
  };
  return <Badge label={map[status][0]} tone={map[status][1]} />;
}

// The calm banner at the top
function OfflineBanner({ text, onRetry }) {
  const { colors } = useApp();
  return (
    <View style={{ backgroundColor: colors.warnSoft, borderColor: colors.warn, borderWidth: 2, borderRadius: 16, padding: 16, gap: 12 }}>
      <Text accessibilityLiveRegion="polite" style={{ fontSize: 18, color: colors.text }}>
        {text}
      </Text>
      <BigButton label="Check connection" kind="secondary" onPress={onRetry} />
    </View>
  );
}

// A thin strip at the top of EVERY tab while offline (nothing at all when online)
export function OfflineStrip() {
  const { colors } = useApp();
  const online = useOnline();
  if (online) return null;
  return (
    <View accessibilityRole="alert" style={{ backgroundColor: colors.warnSoft, borderBottomColor: colors.warn, borderBottomWidth: 2, paddingVertical: 4, paddingHorizontal: 16 }}>
      <Text style={{ fontSize: 16, fontWeight: "700", color: colors.text, textAlign: "center" }}>{"! No connection"}</Text>
    </View>
  );
}

function Heading({ text }) {
  const { colors } = useApp();
  return <Text style={{ fontSize: 24, fontWeight: "700", color: colors.text }}>{text}</Text>;
}

// ---------- Today, from the saved copy ----------

export function OfflineToday({ retry }) {
  const { colors } = useApp();
  const speaking = speech.useSpeaking();
  const [saved, setSaved] = useState(undefined); // undefined = still loading, null = nothing saved
  const [waiting, setWaiting] = useState(0); // actions waiting to be sent
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(new Date());

  const load = useCallback(async () => {
    try {
      setSaved(await storage.getCache("today"));
      setWaiting(await queueLength());
    } catch (error) {
      setSaved(null);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(() => setNow(new Date()), 60000); // so "Missed" shows up by itself
    return () => {
      clearInterval(timer);
      speech.stop(); // stop reading when leaving the screen
    };
  }, []);

  async function act(dose, action) {
    setBusy(true);
    setMessage("");
    try {
      await recordOfflineAction(dose, action); // saved copy + reminders + queue
      await load();
      setMessage("Saved on this phone. Will sync when the connection is back.");
    } catch (error) {
      setMessage("Could not save that. Please try again.");
    }
    setBusy(false);
  }

  if (saved === undefined) {
    return <Text style={{ fontSize: 18, color: colors.muted, padding: 16, backgroundColor: colors.bg, flex: 1 }}>Loading...</Text>;
  }

  // Use the saved copy only if it was made today
  const usable = saved && isToday(saved.savedAt);
  if (!usable) {
    return (
      <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Card>
          <Heading text="No saved schedule for today." />
          <Text style={{ fontSize: 18, color: colors.muted, marginBottom: 12 }}>Connect to refresh.</Text>
          <BigButton label="Check connection" onPress={retry} />
        </Card>
      </ScrollView>
    );
  }

  const doses = saved.data;
  const taken = doses.filter((d) => d.status === "taken").length;

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
      <OfflineBanner text={"No connection. Showing your saved schedule from " + clockTime(saved.savedAt) + "."} onRetry={retry} />
      {waiting > 0 ? <Text style={{ fontSize: 16, color: colors.muted }}>{waiting + (waiting === 1 ? " change is" : " changes are") + " waiting to sync."}</Text> : null}
      {message ? (
        <Text accessibilityLiveRegion="polite" style={{ fontSize: 18, fontWeight: "600", color: colors.text, backgroundColor: colors.accentSoft, borderColor: colors.accent, borderWidth: 2, borderRadius: 12, padding: 12 }}>
          {message}
        </Text>
      ) : null}

      <Card>
        <Heading text={doses.length ? taken + " of " + doses.length + " taken" : "Nothing to take today"} />
        <BigButton label={speaking ? "Stop reading" : "Read aloud"} kind="secondary" onPress={() => speech.toggle(speechText(doses, now))} />
      </Card>

      {doses.map((dose) => {
        const status = shownStatus(dose, now);
        const open = status === "pending" || status === "missed";
        return (
          <Card key={dose.id} soft={!open}>
            <Text style={{ fontSize: 24, fontWeight: "700", color: open ? colors.text : colors.muted }}>{dose.medicine_name}</Text>
            <Text style={{ fontSize: 24, fontWeight: "700", color: colors.text, marginBottom: 4 }}>{formatTime(dose.time)}</Text>
            {dose.strength ? <Text style={{ fontSize: 18, color: colors.muted }}>{dose.strength}</Text> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginVertical: 8 }}>
              {dose.with_food ? <Badge label="With food" tone="plain" /> : null}
              <StatusBadge status={status} />
            </View>
            {open ? (
              <View style={{ gap: 12 }}>
                <BigButton label={status === "missed" ? "Take it now" : "Taken"} onPress={() => act(dose, "taken")} busy={busy} />
                <BigButton label="Skip" kind="secondary" onPress={() => act(dose, "skip")} disabled={busy} />
              </View>
            ) : null}
          </Card>
        );
      })}
    </ScrollView>
  );
}

// ---------- Medicines, from the saved copy (read-only) ----------

export function OfflineMedicines({ retry }) {
  const { colors } = useApp();
  const [saved, setSaved] = useState(undefined);

  useEffect(() => {
    storage.getCache("medicines").then(setSaved, () => setSaved(null));
  }, []);

  if (saved === undefined) {
    return <Text style={{ fontSize: 18, color: colors.muted, padding: 16, backgroundColor: colors.bg, flex: 1 }}>Loading...</Text>;
  }
  if (!saved) {
    return (
      <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Card>
          <Heading text="No saved medicines yet." />
          <Text style={{ fontSize: 18, color: colors.muted, marginBottom: 12 }}>Connect to load them.</Text>
          <BigButton label="Check connection" onPress={retry} />
        </Card>
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
      <OfflineBanner text={"No connection. Showing your saved medicines from " + clockTime(saved.savedAt) + "."} onRetry={retry} />
      {saved.data.length === 0 ? (
        <Card>
          <Heading text="No medicines yet" />
        </Card>
      ) : null}
      {saved.data.map((m) => (
        <Card key={m.id}>
          <Text style={{ fontSize: 24, fontWeight: "700", color: colors.text }}>{m.name}</Text>
          {m.strength || m.purpose ? <Text style={{ fontSize: 18, color: colors.text }}>{[m.strength, m.purpose].filter(Boolean).join(" · ")}</Text> : null}
          {m.as_needed ? (
            m.last_taken_at ? <Text style={{ fontSize: 18, color: colors.muted }}>{"Last taken " + clockTime(m.last_taken_at)}</Text> : null
          ) : (
            <Text style={{ fontSize: 18, color: colors.muted }}>{"Times: " + (m.times.length ? m.times.map(formatTime).join(", ") : "none set")}</Text>
          )}
          <Text style={{ fontSize: 18, color: colors.text }}>{m.stock + (m.stock === 1 ? " tablet left" : " tablets left")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
            {m.as_needed ? <Badge label="When needed" tone="ok" /> : null}
            {m.low_stock ? <Badge label="! Low stock" tone="warn" /> : null}
            {m.with_food ? <Badge label="With food" tone="plain" /> : null}
          </View>
        </Card>
      ))}
    </ScrollView>
  );
}

// ---------- Dashboard and Ask Saathi need the server ----------

export function NeedsConnection({ navigation, retry }) {
  const { colors } = useApp();
  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, gap: 12, flexGrow: 1, justifyContent: "center" }}>
      <Card>
        <Heading text="No connection" />
        <Text style={{ fontSize: 18, color: colors.text, marginBottom: 16 }}>This screen needs a connection. Your Today schedule still works offline.</Text>
        <View style={{ gap: 12 }}>
          <BigButton label="Open Today" onPress={() => navigation.navigate("Today")} />
          <BigButton label="Try again" kind="secondary" onPress={retry} />
        </View>
      </Card>
    </ScrollView>
  );
}
