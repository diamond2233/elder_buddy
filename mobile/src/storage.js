// Saving small things on the phone.
// The login token is a secret, so it goes in secure storage (encrypted by the phone).
// The server address and theme choice are not secret, so plain storage is fine.
import * as SecureStore from "expo-secure-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DEFAULT_SERVER_URL } from "./config";

const TOKEN_KEY = "saathi_token";
const SERVER_KEY = "saathi_server_url";
const THEME_KEY = "saathi_theme_mode";

export async function getToken() {
  return SecureStore.getItemAsync(TOKEN_KEY);
}
export async function saveToken(token) {
  await SecureStore.setItemAsync(TOKEN_KEY, token);
}
export async function clearToken() {
  await SecureStore.deleteItemAsync(TOKEN_KEY);
}

export async function getServerUrl() {
  return (await AsyncStorage.getItem(SERVER_KEY)) || DEFAULT_SERVER_URL;
}
export async function saveServerUrl(url) {
  await AsyncStorage.setItem(SERVER_KEY, url);
}

// "light", "dark" or "auto" (follow the phone)
export async function getThemeMode() {
  const mode = await AsyncStorage.getItem(THEME_KEY);
  return mode === "light" || mode === "dark" ? mode : "auto";
}
export async function saveThemeMode(mode) {
  await AsyncStorage.setItem(THEME_KEY, mode);
}
