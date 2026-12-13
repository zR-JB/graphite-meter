import { expect, test } from "bun:test";
import { classify } from "../../engine/net/paths";
import { page, h, wt, preflight as advertised } from "../../engine/net/fakes.testutil";
import { preflight } from "../../protocol/documents";
import { MISSING } from "../../view/format";
import { capabilities, evidence, httpPaths, loadSummary } from "./facts";

test("load reads busy only past half the slots, and not at all without a limit", () => {
  const busy = (active: number, max: number) => loadSummary({ active, max })?.includes("busy");
  expect([busy(0, 4), busy(1, 2), busy(3, 4)]).toEqual([false, false, true]);
  expect(loadSummary({ active: 0, max: 0 })).toBeNull();
  expect(loadSummary(undefined)).toBeNull();
});

test("each side's HTTP version reads on its own, unknown until either reports", () => {
  const both = evidence("h2", "http/1.1", MISSING);
  expect(both.indexOf("HTTP/2")).toBeLessThan(both.indexOf("HTTP/1.1"));
  expect(evidence(null, "h3", MISSING)).toContain("HTTP/3");
  expect(evidence(null, null, MISSING)).toBe(MISSING);
});

test("a server supports what it advertises; latency targets are no HTTP paths", () => {
  const { capabilities: targets } = preflight(
    advertised([h(".", "http2"), h("http://clear.example", "http1")], [wt(".")]),
  );
  const discovery = classify(targets, page.origin, page);
  expect(httpPaths(discovery)).toEqual(["HTTP/2 (TLS)", "HTTP/1.1 (clear)"]);
  expect(capabilities(discovery, "throughput")).toEqual([
    "Fetch streams",
    "Some clear origins blocked by this page",
  ]);
  expect(capabilities(discovery, "latency")).toEqual(["WebTransport datagrams"]);
  expect(httpPaths(null)).toBeNull();
});
