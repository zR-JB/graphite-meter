// The marks preferences leave on the page: the resolved theme, the browser bar's color, and how explanations open.
import { applyTheme, resolveTheme, SYSTEM_LIGHT } from "../../../auth/theme";
import type { PreferenceSignals } from "../../app/preferences";
import { computed, effect, type Read } from "../../lib/signal";
import { media } from "./layout";

/** Keeps `<html data-theme>`, the theme-color metas and `data-explanations` in step with the preferences; returns the resolved theme. */
export function markDocument(
  preferences: Pick<PreferenceSignals, "theme" | "explanations">,
): Read<"light" | "dark"> {
  const systemLight = media(SYSTEM_LIGHT);
  const resolved = computed(() => resolveTheme(preferences.theme(), systemLight()));
  const root = document.documentElement;
  effect(() => applyTheme(resolved()));
  effect(() => {
    root.dataset.explanations = preferences.explanations();
  });
  return resolved;
}
