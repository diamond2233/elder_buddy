// Colours and the app-wide settings.
// The colours below are copied from the web screens (backend/web/css/app.css), so the
// native screens and the web screens look like one app. A backend test checks they match.
import { createContext, useContext } from "react";

export const LIGHT = {
  bg: "#faf9f6",
  card: "#ffffff",
  border: "#d3d9d7",
  text: "#14201f",
  muted: "#44504f",
  accent: "#0f766e", // calm teal: the only accent colour
  accentText: "#ffffff", // text on top of the accent
  accentSoft: "#e1f2ef",
  danger: "#b42318",
  dangerSoft: "#fdeceb",
  warn: "#8a4b00",
  warnSoft: "#fff3d6",
};

export const DARK = {
  bg: "#0e1514",
  card: "#162120",
  border: "#2b3b39",
  text: "#eef5f4",
  muted: "#b4c4c2",
  accent: "#3fd0c0",
  accentText: "#052421",
  accentSoft: "#17332f",
  danger: "#ff9a90",
  dangerSoft: "#3a1f1d",
  warn: "#ffcf70",
  warnSoft: "#3a2d12",
};

// Everything the screens share: colours, who is logged in, the server address and so on.
// App.js fills it in; screens read it with useApp().
export const AppContext = createContext(null);

export function useApp() {
  return useContext(AppContext);
}
