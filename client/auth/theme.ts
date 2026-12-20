import { isRecord } from "../src/lib/decode";

export const STORAGE_KEY = "graphite-meter:v1";

export const THEME = {
  light: { label: "Light", icon: "sun", next: "dark" },
  dark: { label: "Dark", icon: "moon", next: "auto" },
  auto: { label: "Auto", icon: "contrast", next: "light" },
} as const;
export type Theme = keyof typeof THEME;
export const SYSTEM_LIGHT = "(prefers-color-scheme: light)";

export function themeChoice(value: unknown): Theme {
  return value === "dark" || value === "light" ? value : "auto";
}

export function resolveTheme(theme: Theme, light: boolean): "dark" | "light" {
  return theme === "auto" ? (light ? "light" : "dark") : theme;
}

export function applyTheme(theme: "dark" | "light"): void {
  document.documentElement.dataset.theme = theme;
  for (const meta of document.querySelectorAll<HTMLMetaElement>("meta[data-scheme]"))
    meta.media = meta.dataset.scheme === theme ? "all" : "not all";
}

export function storedPreferences(storage?: Storage | null) {
  try {
    const text = (storage === undefined ? localStorage : storage)?.getItem(STORAGE_KEY);
    const value: unknown = text && JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export function prePaintTheme(): void {
  applyTheme(
    resolveTheme(themeChoice(storedPreferences()?.theme), matchMedia(SYSTEM_LIGHT).matches),
  );
}

export function authTheme(): void {
  const button = document.querySelector<HTMLButtonElement>("[data-theme-key]")!;
  const system = matchMedia(SYSTEM_LIGHT);
  let theme: Theme;
  const show = () => {
    applyTheme(resolveTheme(theme, system.matches));
    button.textContent = "Theme: " + THEME[theme].label;
  };
  const load = () => {
    theme = themeChoice(storedPreferences()?.theme);
    show();
  };
  button.onclick = () => {
    theme = THEME[theme].next;
    show();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...storedPreferences(), theme }));
    } catch {}
  };
  system.addEventListener("change", show);
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === null) load();
  });
  load();
  button.hidden = false;
}
