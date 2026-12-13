import { expect, test } from "bun:test";
import { parseRoute } from "./navigation";
import { focusMove } from "./shell";

test("focus goes to an opened panel's title, back from a closed panel it was in, and to a workspace reached by Back", () => {
  const facts = {
    holder: null,
    focused: () => true,
    wanted: null,
    fromHistory: false,
    flyout: false,
  } as const;
  for (const [from, to, shown, overrides, expected] of [
    ["#/", "#/settings", ["settings"], {}, { to: "title", panel: "settings" }],
    ["#/settings", "#/endpoint", ["details"], {}, { to: "title", panel: "details" }],
    ["#/endpoint", "#/?panels=endpoint&dialog=legal", ["details"], { wanted: "element" }, null],
    ["#/", "#/history", [], { wanted: "keep" }, null],
    ["#/", "#/history", [], { wanted: "element" }, { to: "wanted" }],
    ["#/history", "#/", [], { wanted: "workspace" }, { to: "workspace" }],
    ["#/settings", "#/", [], { holder: "settings" }, { to: "invoker", panel: "settings" }],
    // Focus elsewhere stays there. Focus that fell to the page as the panel closed goes back to its invoker.
    ["#/settings", "#/", [], {}, null],
    ["#/settings", "#/", [], { focused: () => false }, { to: "invoker", panel: "settings" }],
    // Two docks collapsing into one close the first, which the layout already hid.
    [
      "#/?panels=settings,endpoint",
      "#/endpoint",
      ["details"],
      { holder: "settings", focused: () => false },
      { to: "invoker", panel: "settings" },
    ],
    [
      "#/?panels=settings,endpoint",
      "#/",
      [],
      { holder: "settings" },
      { to: "invoker", panel: "settings" },
    ],
    ["#/history", "#/", [], { fromHistory: true }, { to: "workspace" }],
    [
      "#/history?panels=settings",
      "#/?panels=settings",
      ["settings"],
      { fromHistory: true, flyout: true },
      null,
    ],
    ["#/history", "#/?dialog=legal", [], { fromHistory: true }, null],
    ["#/history", "#/", [], {}, null],
  ] as const)
    expect(
      focusMove({ ...facts, ...overrides, before: parseRoute(from), after: parseRoute(to), shown }),
      `${from} → ${to}`,
    ).toEqual(expected);
});
