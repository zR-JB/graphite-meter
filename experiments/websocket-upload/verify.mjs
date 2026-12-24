import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

const origin = "http://127.0.0.1:7246";
const signal = AbortSignal.timeout(8000);
const deadline = new Promise((_, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason));
});

async function request(method, path, init) {
  const response = await fetch(origin + path, { method, signal, ...init });
  assert(response.ok, `${method} ${path.split("?")[0]} returned ${response.status}`);
  const body = await response.text();
  return body && JSON.parse(body);
}

const { token, uploads: [id] } = await request("POST", "/lease", {
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ measurements: 2, sessions: 0, uploads: 1 }),
});
await request("DELETE", "/lease", { headers: { "Graphite-Meter-Lease": token } });
const query = "?id=" + encodeURIComponent(id);
const checkpoint = async () => (await request("POST", "/upload/checkpoint" + query)).bytes;
const lanes = Array.from({ length: 2 }, () => {
  const socket = new WebSocket(origin.replace("http:", "ws:") + "/ws/upload" + query);
  const closed = new Promise(resolve => socket.onclose = resolve);
  const opened = new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Upload socket refused"));
  });
  return { socket, opened, closed };
});

try {
  await Promise.race([Promise.all(lanes.map(lane => lane.opened)), deadline]);
  let total = 0;
  for (const size of [1, 125, 126, 65535, 65536, 131000, 524000, 1048576, 131000, 524000]) {
    for (const { socket } of lanes) {
      socket.send(randomBytes(size));
      total += size;
    }
  }
  let seen = await checkpoint();
  while (seen < total) {
    await wait(15, undefined, { signal });
    seen = await checkpoint();
  }
  assert.equal(seen, total);
  await request("DELETE", "/upload/progress" + query);
  await Promise.race([Promise.all(lanes.map(lane => lane.closed)), deadline]);
  assert.equal(await checkpoint(), total);
  console.log(`Verified ${total} received payload bytes across both sockets`);
} finally {
  for (const { socket } of lanes) socket.close();
}
