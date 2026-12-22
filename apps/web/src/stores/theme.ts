import { createSignal } from "solid-js";

export type ThemePref = "system" | "light" | "dark";
export type Theme = "dark" | "light";
export type Density = "comfortable" | "compact";

const THEME_KEY = "relay.theme";
const DENSITY_KEY = "relay.density";

function systemTheme(): Theme {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function readThemePref(): ThemePref {
  const stored = localStorage.getItem(THEME_KEY);
  return stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
}

function resolveTheme(pref: ThemePref): Theme {
  return pref === "system" ? systemTheme() : pref;
}

const initialPref = readThemePref();
const [themePref, setThemePrefSignal] = createSignal<ThemePref>(initialPref);
const [theme, setThemeSignal] = createSignal<Theme>(resolveTheme(initialPref));

function apply(t: Theme) {
  document.documentElement.classList.toggle("dark", t === "dark");
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", t === "dark" ? "#2b2c31" : "#101318");
}

export function useTheme() {
  return { theme, themePref };
}

export function setThemePref(pref: ThemePref) {
  setThemePrefSignal(pref);
  localStorage.setItem(THEME_KEY, pref);
  const resolved = resolveTheme(pref);
  setThemeSignal(resolved);
  apply(resolved);
}

export function toggleTheme() {
  const next: Theme = theme() === "dark" ? "light" : "dark";
  setThemePref(next);
}

// Track OS appearance live while set to "system".
const media = window.matchMedia("(prefers-color-scheme: dark)");
const onMediaChange = () => {
  if (themePref() !== "system") return;
  const resolved = systemTheme();
  setThemeSignal(resolved);
  apply(resolved);
};
media.addEventListener("change", onMediaChange);

// apply once at module load - index.html defaults to .dark
apply(theme());
localStorage.removeItem("relay.accent"); // dropped pref - brand is fixed

// --- spacing density ---

function readDensity(): Density {
  return localStorage.getItem(DENSITY_KEY) === "compact" ? "compact" : "comfortable";
}

const initialDensity = readDensity();
const [density, setDensitySignal] = createSignal<Density>(initialDensity);

function applyDensity(d: Density) {
  document.documentElement.dataset.density = d;
}

export function useDensity() {
  return { density };
}

export function setDensity(d: Density) {
  setDensitySignal(d);
  localStorage.setItem(DENSITY_KEY, d);
  applyDensity(d);
}

applyDensity(initialDensity);

// --- chat layout ---
// "grouped" = left-aligned Discord-style rows (default). "bubbles" =
// WhatsApp-style two-sided bubbles: own messages right, others left.

export type ChatStyle = "grouped" | "bubbles";

const [chatStyle, setChatStyleSignal] = createSignal<ChatStyle>(
  localStorage.getItem("relay.chatStyle") === "bubbles"
    ? "bubbles"
    : "grouped",
);

export function useChatStyle() {
  return { chatStyle };
}

export function setChatStyle(s: ChatStyle) {
  setChatStyleSignal(s);
  localStorage.setItem("relay.chatStyle", s);
}

// --- clock ---
// "system" follows the OS locale; "12"/"24" pin the hour format for message
// timestamps regardless of locale.

export type ClockFormat = "system" | "12" | "24";

const [clockFormat, setClockSignal] = createSignal<ClockFormat>(
  (localStorage.getItem("relay.clock") as ClockFormat) || "system",
);

export function useClock() {
  return { clockFormat };
}

export function setClockFormat(f: ClockFormat) {
  setClockSignal(f);
  localStorage.setItem("relay.clock", f);
}
