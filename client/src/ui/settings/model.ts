// Holds the Settings rules that need no page, from stepper arithmetic to typed values and presets.
import { DURATION_LIMITS, DURATION_PRESETS } from "../../app/preferences";
import type { TestConfig } from "../../engine/types";
import { fmtStageTime, parseDuration } from "../../view/format";

export type Preset = keyof typeof DURATION_PRESETS;
export const PRESETS = Object.keys(DURATION_PRESETS) as Preset[];
export type Direction = 1 | -1;
export type Field = "streams" | keyof TestConfig["duration"];
const KEYS = Object.keys(DURATION_LIMITS) as (keyof TestConfig["duration"])[];

/** A stage's step grows with its time and is chosen from the value being left, so 10 s steps down by 0.5 s and up by 1 s. */
function step(field: Field, ms: number, direction: Direction): number {
  if (field === "streams") return 1;
  if (field === "warmupMs") return 100;
  const from = direction < 0 ? ms - 1 : ms;
  if (from < 10_000) return 500;
  if (from < 60_000) return 1_000;
  if (from < 600_000) return 10_000;
  return from < 3_600_000 ? 60_000 : 300_000;
}

export function stepOnGrid(field: Field, value: number, direction: Direction) {
  const size = step(field, value, direction);
  return direction > 0
    ? Math.floor(value / size) * size + size
    : Math.ceil(value / size) * size - size;
}

export function typedValue(field: Field, text: string): number | null {
  if (field === "streams") {
    const count = Number(text);
    return text.trim() && Number.isInteger(count) ? count : null;
  }
  const ms = parseDuration(text);
  return ms === null ? null : parseDuration(fmtStageTime(ms));
}

export const presetOf = (duration: TestConfig["duration"]): Preset | null =>
  PRESETS.find((preset) => KEYS.every((key) => DURATION_PRESETS[preset][key] === duration[key])) ??
  null;
