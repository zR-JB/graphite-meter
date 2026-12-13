import { expect, test } from "bun:test";
import {
  appRoute,
  closePanel,
  openPanel,
  parseRoute,
  serializeRoute,
  withLegal,
  withWorkspace,
} from "./navigation";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("hashes parse to routes and serialize to their shortest canonical form", () => {
  for (const [hash, canonical] of [
    ["", "#/"],
    ["#/", "#/"],
    ["#/settings", "#/settings"],
    ["#/endpoint", "#/endpoint"],
    ["#/legal", "#/legal"],
    ["#/settings?dialog=legal", "#/?panels=settings&dialog=legal"],
    ["#/endpoint?panels=settings", "#/?panels=endpoint,settings"],
    [
      `#/history/${ID}?panels=settings,settings&dialog=legal`,
      `#/history/${ID}?panels=settings&dialog=legal`,
    ],
    ["#/history?panels=bogus,endpoint", "#/history?panels=endpoint"],
    ["#/history?panels=valueOf,settings", "#/history?panels=settings"],
    ["#/?panels=toString", "#/"],
    ["#xsettings", "#/not-found"],
    ["#/constructor", "#/not-found"],
    ["#/__proto__", "#/not-found"],
    ["#/history/", "#/not-found"],
    ["#/history/not-a-uuid", "#/not-found"],
    ["#/history/%E0%A4%A", "#/not-found"],
    ["#/settings/", "#/not-found"],
    ["#/not-found", "#/not-found"],
    [`#/?panels=${"x".repeat(4_096)}`, "#/not-found"],
  ] as const)
    expect(serializeRoute(parseRoute(hash)), hash).toBe(canonical);
  expect(parseRoute("#/endpoint")).toEqual(appRoute({ kind: "measurement" }, ["details"]));
});

test("route changes keep what they do not touch; the last opened panel goes to the end", () => {
  const route = appRoute({ kind: "history", id: ID }, ["settings"], true);
  expect(serializeRoute(withWorkspace(route, { kind: "measurement" }))).toBe(
    "#/?panels=settings&dialog=legal",
  );
  expect(serializeRoute(openPanel(openPanel(route, "details"), "settings"))).toBe(
    `#/history/${ID}?panels=endpoint,settings&dialog=legal`,
  );
  expect(serializeRoute(withLegal(closePanel(route, "settings"), false))).toBe(`#/history/${ID}`);
  expect(serializeRoute(openPanel({ kind: "not-found" }, "details"))).toBe("#/endpoint");
});
