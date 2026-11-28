// The three calls the native screens make. Everything else is done by the web screens.
import { cleanServerUrl } from "./config";
import { getServerUrl } from "./storage";

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status; // 0 means "could not reach the server"
  }
}

// One place that sends a request and turns problems into plain sentences
async function send(path, { method = "GET", token, body, headers = {}, baseUrl, timeoutMs = 10000 } = {}) {
  const base = cleanServerUrl(baseUrl || (await getServerUrl()));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs); // do not wait forever
  try {
    const response = await fetch(base + path, {
      method,
      body,
      signal: controller.signal,
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
    });
    let data = null;
    try {
      data = await response.json();
    } catch (e) {
      // some replies have no body
    }
    if (!response.ok) {
      const text = data && typeof data.detail === "string" ? data.detail : "Something went wrong. Please try again.";
      throw new ApiError(text, response.status);
    }
    return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("Cannot reach the server. Check the server address and your internet.", 0);
  } finally {
    clearTimeout(timer);
  }
}

// Is the server there? Used by "Test connection" and the connection heartbeat. Returns true or false.
// No answer within timeoutMs counts as "not there".
export async function health(serverUrl, timeoutMs = 5000) {
  try {
    const data = await send("/health", { baseUrl: serverUrl, timeoutMs: timeoutMs });
    return !!data && data.status === "ok";
  } catch (error) {
    return false;
  }
}

// Log in with name + PIN. The backend wants a form (not JSON). Returns the token.
export async function login(name, pin) {
  const form = "username=" + encodeURIComponent(name) + "&password=" + encodeURIComponent(pin);
  try {
    const data = await send("/auth/token", {
      method: "POST",
      body: form,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    return data.access_token;
  } catch (error) {
    if (error.status === 401) throw new ApiError("That name or PIN is not right. Please try again.", 401);
    throw error;
  }
}

// A new family signs up (POST /auth/register). The server makes the family and a caregiver and
// answers like login does. Its error sentences (like "That name is taken. Try another.") come through as they are.
export async function register(familyName, name, pin) {
  const data = await send("/auth/register", {
    method: "POST",
    body: JSON.stringify({ family_name: familyName, name: name, pin: pin }),
    headers: { "Content-Type": "application/json" },
  });
  return data.access_token;
}

// Who is logged in? Returns { id, name, role, household }.
export async function me(token) {
  return send("/me", { token });
}

// Read something from the server (needs the login token). Used by the reminders.
export async function getJson(path, token) {
  return send(path, { token });
}

// Send an action (like marking a dose taken). Needs the login token.
export async function postJson(path, token) {
  return send(path, { method: "POST", token });
}
