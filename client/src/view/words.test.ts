import { expect, test } from "bun:test";
import { FAILURE_REASONS } from "../protocol/reasons";
import { allServersLabel, reasonLabel, serverLabel } from "./words";

test("a known failure reads as its label, a renamed one as its new label, and any other reason as a measurement issue", () => {
  expect(reasonLabel("timeout")).toBe(FAILURE_REASONS.timeout);
  expect(reasonLabel("preparation-failed")).toBe(FAILURE_REASONS["path-failed"]);
  for (const reason of ["", "dns-failure", "toString", "__proto__"])
    expect(reasonLabel(reason)).toBe("Measurement issue");
});

test("a server reads its name and location once, and all servers count who stayed", () => {
  const servers: [{ name: string; location?: string }, string][] = [
    [{ name: "Nuremberg", location: "Nuremberg, DE" }, "Nuremberg, DE"],
    [{ name: "nuremberg", location: "Nuremberg, DE" }, "Nuremberg, DE"],
    [{ name: "Hetzner Nuremberg", location: "nuremberg" }, "Hetzner Nuremberg"],
    [{ name: "Home lab", location: "Berlin, DE" }, "Home lab, Berlin, DE"],
    [{ name: "Frankfurt" }, "Frankfurt"],
    [{ name: "Edge", location: "" }, "Edge"],
  ];
  for (const [server, label] of servers)
    expect(serverLabel(server), JSON.stringify(server)).toBe(label);
  const counts: [number, number, number, string][] = [
    [3, 3, 3, "3 servers"],
    [3, 2, 3, "2 of 3 servers"],
    [3, 0, 1, "1 of 3 servers"],
    [3, 0, 0, "0 of 3 servers"],
  ];
  for (const [total, stayed, measured, label] of counts)
    expect(allServersLabel(total, stayed, measured)).toBe(label);
});
