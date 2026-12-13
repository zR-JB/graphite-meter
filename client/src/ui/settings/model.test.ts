import { expect, test } from "bun:test";
import { stepOnGrid, typedValue, type Direction } from "./model";

test("steps from a typed stage time use the grid on the side being entered", () => {
  const cases: [string, Direction, number][] = [
    ["9.96", -1, 9500],
    ["10", 1, 11000],
    ["10.5", 1, 11000],
    ["10.5", -1, 10000],
    ["59.96", -1, 59000],
    ["1:00", 1, 70000],
    ["10 min", 1, 660000],
    ["1h", -1, 3540000],
    ["1h", 1, 3900000],
  ];
  for (const [draft, direction, next] of cases) {
    const ms = typedValue("downloadMs", draft)!;
    expect(stepOnGrid("downloadMs", ms, direction), draft).toBe(next);
  }
});
