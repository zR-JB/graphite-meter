import { afterEach, expect, test } from "bun:test";
import { fakeNet, granted, publicAuth, type Answer } from "./fakes.testutil";
import { createLease, LeaseRefused } from "./lease";

const PEER = "https://peer.example";
const entry = { id: "peer", url: PEER, name: "Peer", additionalOrigins: [] };
let net: ReturnType<typeof fakeNet> | null = null;
afterEach(() => net?.restore());

test("a hung lease update times out without stranding admission behind its queue", async () => {
  let hanging = false;
  const { lease, asked } = leased((init) => (hanging ? "hang" : granted(init)));
  const signal = new AbortController().signal;
  const release = await lease.hold({ measurements: 4, sessions: 0 }, signal);
  hanging = true;
  release();
  const refused = lease
    .hold({ measurements: 8, sessions: 0 }, signal)
    .catch((error: Error) => error);
  await net!.advance(5_001);
  expect((await refused) instanceof DOMException).toBe(true);
  hanging = false;
  await net!.advance();
  const recovered = lease.hold({ measurements: 2, sessions: 0 }, signal);
  await net!.advance(5_001);
  const recover = await recovered;
  expect(asked().at(-1)?.body.measurements).toBe(3);
  recover();
});

/** A lease of the peer whose `/lease` answers come from `answer`, and what each request asked. */
function leased(answer: (init: RequestInit) => Answer = granted) {
  net = fakeNet(
    () => ({ status: 404 }),
    (_, init) => answer(init),
  );
  const asked = () =>
    net!.requests.map(({ url, init }) => ({
      method: init.method,
      url: url.href,
      lease: new Headers(init.headers).get("Graphite-Meter-Lease"),
      body: init.body ? JSON.parse(String(init.body)) : null,
    }));
  return { lease: createLease(PEER, publicAuth(entry)), asked };
}

test("a lease holds the bus and each need until released, presented on requests and in socket URLs, then ends", async () => {
  const { lease, asked } = leased();
  expect(lease.socket(`${PEER}/ws/ping`)).toBe(`${PEER}/ws/ping`);
  const signal = new AbortController().signal;
  const run = await lease.hold({ measurements: 10, sessions: 2 }, signal, 2);
  const check = await lease.hold({ measurements: 1, sessions: 1 }, signal);
  expect(lease.request(`${PEER}/download?bytes=1`, "GET").headers).toEqual({
    "Graphite-Meter-Lease": "gml_t",
  });
  expect(lease.socket("wss://peer.example/ws/ping")).toBe("wss://peer.example/ws/ping?lease=gml_t");
  expect(lease.socket(`${PEER}/wt/upload?id=u`)).toBe(`${PEER}/wt/upload?id=u&lease=gml_t`);
  const ids = [await lease.upload(signal), await lease.upload(signal)];
  expect(new Set(ids).size).toBe(2);
  check();
  check();
  await net!.advance();
  run();
  lease.end();
  await net!.advance();
  expect(
    asked().map(({ method, lease, body }) => [method, lease, body?.measurements, body?.sessions]),
  ).toEqual([
    ["POST", null, 11, 2],
    ["POST", "gml_t", 12, 3],
    ["POST", "gml_t", 11, 2],
    ["POST", "gml_t", 1, 0],
    ["DELETE", "gml_t", undefined, undefined],
  ]);
  expect(lease.socket("wss://peer.example/ws/ping")).toBe("wss://peer.example/ws/ping");
});

test("a refusal names the share or the capacity and holds nothing more, and a later id is minted on demand", async () => {
  const answers: Answer[] = [
    { status: 503, headers: { "Graphite-Meter-Refusal": "server-capacity" } },
    { status: 429 },
    { status: 500 },
  ];
  const { lease, asked } = leased((init) => answers.shift() ?? granted(init));
  const signal = new AbortController().signal;
  const need = { measurements: 4, sessions: 0 };
  const refusals = [];
  for (let attempt = 0; attempt < 3; attempt++)
    refusals.push(await lease.hold(need, signal).catch((error: Error) => error));
  expect(refusals.map((error) => error instanceof LeaseRefused && error.reason)).toEqual([
    "server-capacity",
    "client-limit",
    false,
  ]);
  expect(refusals.map((error) => (error as Error).message)).toEqual([
    "Server at capacity",
    "Limit reached for your address or sign-in",
    "The server did not admit the test (HTTP 500)",
  ]);
  await lease.renew();
  expect(await lease.upload(signal)).toMatch(/^gmu_/);
  expect(asked().map(({ body }) => body)).toEqual([
    { measurements: 5, sessions: 0, uploads: 0 },
    { measurements: 5, sessions: 0, uploads: 0 },
    { measurements: 5, sessions: 0, uploads: 0 },
    { measurements: 1, sessions: 0, uploads: 0 },
    { measurements: 1, sessions: 0, uploads: 1 },
  ]);
});

test("lease.socket validates destination origin before attaching a lease", async () => {
  const { lease } = leased(granted);
  await lease.renew();
  expect(lease.socket("wss://peer.example/ws/ping")).toBe("wss://peer.example/ws/ping?lease=gml_t");
  expect(() => lease.socket("wss://evil.example/ws/ping")).toThrow();
});
