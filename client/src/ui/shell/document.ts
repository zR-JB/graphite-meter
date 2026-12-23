// The marks preferences leave on the page: the resolved theme, and the browser bar's color.
import { applyTheme, resolveTheme, SYSTEM_LIGHT } from "../../../auth/theme";
import type { PreferenceSignals } from "../../app/preferences";
import { computed, effect, type Read } from "../../lib/signal";
import { media } from "./layout";

/** Keeps `<html data-theme>`, and the theme-color metas in step with the preference; returns the resolved theme. */
export function markDocument(
  preferences: Pick<PreferenceSignals, "theme">,
): Read<"light" | "dark"> {
  const systemLight = media(SYSTEM_LIGHT);
  const resolved = computed(() => resolveTheme(preferences.theme(), systemLight()));
  effect(() => applyTheme(resolved()));
  return resolved;
}
