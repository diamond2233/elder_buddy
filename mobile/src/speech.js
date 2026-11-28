// Read aloud with the phone's own voice (expo-speech). Used by the offline Today screen and by
// the web screens (they send {type: "speak", text} and the app speaks it).
// Tapping again stops it. English (India) if the phone has that voice, otherwise the default voice.
import { useEffect, useState } from "react";
import * as Speech from "expo-speech";

let speaking = false;
const listeners = new Set();
let indianEnglish; // undefined = not checked yet, "en-IN" = available, null = use the default voice

function setSpeaking(value) {
  speaking = value;
  listeners.forEach((listener) => listener(value));
}

async function pickLanguage() {
  if (indianEnglish !== undefined) return indianEnglish;
  try {
    const voices = await Speech.getAvailableVoicesAsync();
    const found = voices.some((v) => (v.language || "").replace("_", "-").toLowerCase() === "en-in");
    indianEnglish = found ? "en-IN" : null;
  } catch (error) {
    indianEnglish = null;
  }
  return indianEnglish;
}

export async function stop() {
  try {
    await Speech.stop();
  } catch (error) {
    // nothing was speaking
  }
  setSpeaking(false);
}

export async function speak(text) {
  const clean = String(text || "").trim().slice(0, Speech.maxSpeechInputLength || 4000);
  if (!clean) return;
  const language = await pickLanguage();
  const base = {
    onDone: () => setSpeaking(false),
    onStopped: () => setSpeaking(false),
    onError: () => setSpeaking(false),
  };
  setSpeaking(true);
  try {
    if (language) {
      // if the Indian voice fails, fall back to the default voice once
      Speech.speak(clean, {
        ...base,
        language: language,
        onError: () => {
          indianEnglish = null;
          try {
            Speech.speak(clean, base);
          } catch (error) {
            setSpeaking(false);
          }
        },
      });
    } else {
      Speech.speak(clean, base);
    }
  } catch (error) {
    console.warn("Saathi: could not read aloud:", error && error.message);
    setSpeaking(false);
  }
}

// One button does both: tap to start, tap again to stop
export async function toggle(text) {
  if (speaking) await stop();
  else await speak(text);
}

// For screens: is it speaking right now?
export function useSpeaking() {
  const [value, setValue] = useState(speaking);
  useEffect(() => {
    setValue(speaking);
    listeners.add(setValue);
    return () => listeners.delete(setValue);
  }, []);
  return value;
}
