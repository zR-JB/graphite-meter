import type { HistoryRecord } from "../src/app/history/records";
import { grid, incoherence, type StagePlans } from "../src/engine/run/result";
import type { TestConfig as RunnerConfig } from "../src/engine/types";
import { planned, STAGES } from "../src/engine/run/schedule";
import { describe, launch, type Server } from "./servers";
import { expect, settled, type Locator, type Page } from "./webview";

/** The History database: the contract this suite holds the client to, written out on its own. */
export const HISTORY_DB = {
  name: "graphite-meter",
  version: 4,
  resultsStore: "results",
  resultKeyPath: "id",
  completedAtIndex: "completedAt",
  metadataStore: "meta",
  metadataKeyPath: "key",
  clearsKey: "clears",
} as const;

const env = JSON.parse(process.env.GM_E2E ?? '{ "fleet": [] }');
export const fleet: Server[] = env.fleet;
export const [home, frankfurt, amsterdam, helsinki, locked] = fleet as [
  Server,
  Server,
  Server,
  Server,
  Server,
];
export const password: string = env.password;
export const passwordHash: string = env.passwordHash;

export const catalog = (...servers: Server[]) => ({
  GM_SERVER_CATALOG: JSON.stringify({
    servers: servers.map(({ id, name, url }) => ({ id, name, url })),
  }),
});

/** A server of its own, `env` possibly depending on it. */
export async function spawnPeer(
  name: string,
  env: Record<string, string> | ((server: Server) => Record<string, string>) = {},
) {
  const server = await describe(name.toLowerCase(), name);
  const child = await launch(
    JSON.parse(process.env.GM_E2E_LAUNCH!),
    server,
    typeof env === "function" ? env(server) : env,
  );
  return Object.assign(child, { server });
}

export const baseConfig = {
  transports: {
    throughputTarget: "auto",
    latencyTarget: "transport:websocket",
  },
  stages: { latency: true, download: true, upload: true, bidirectional: false },
  duration: {
    warmupMs: 0,
    latencyMs: 1000,
    downloadMs: 1000,
    uploadMs: 1000,
    bidirectionalMs: 1000,
  },
  adaptive: false,
  transferStreams: { mode: "forced", count: 1 },
};
/** The shortest tests that save a result, without and with a throughput card. */
export const latencyOnly = {
  stages: { latency: true, download: false, upload: false, bidirectional: false },
};
export const downloadOnly = {
  stages: { latency: false, download: true, upload: false, bidirectional: false },
};

export interface Seed {
  servers?: Pick<Server, "id" | "url">[];
  config?: Partial<Omit<RunnerConfig, "duration" | "stages" | "transports">> & {
    duration?: Partial<RunnerConfig["duration"]>;
    stages?: Partial<RunnerConfig["stages"]>;
    transports?: Partial<RunnerConfig["transports"]>;
  };
}

/** The plan each stage ran under, as far as saved settings tell: an adaptive run may have finished any stage early. */
export const plansOf = (
  config: Pick<RunnerConfig, "stages" | "duration" | "adaptive">,
): StagePlans =>
  Object.fromEntries(
    STAGES.map((stage) => [
      stage,
      {
        planned: planned(config, stage),
        durationMs: config.duration[`${stage}Ms`],
        early: config.adaptive,
      },
    ]),
  ) as StagePlans;

export async function open(page: Page, origin = home.url, seed: Seed = {}) {
  if (fleet.length) await page.clearStorage(fleet.flatMap(({ http, url }) => [http, url]));
  const { config, servers } = seed;
  await page.addInitScript(
    ({ servers, config }) => {
      if (localStorage.getItem("graphite-meter:v1")) return;
      if (servers)
        localStorage.setItem("graphite-meter:server-selection:v1", JSON.stringify(servers));
      localStorage.setItem(
        "graphite-meter:v1",
        JSON.stringify({ config, resultHistoryPreference: "enabled" }),
      );
    },
    {
      servers: servers?.map(({ id, url }) => ({ id, url })),
      config: {
        ...baseConfig,
        ...config,
        stages: { ...baseConfig.stages, ...config?.stages },
        duration: { ...baseConfig.duration, ...config?.duration },
        transports: { ...baseConfig.transports, ...config?.transports },
      },
    },
  );
  await page.goto(origin);
}

export async function openGroup(page: Page, config: Seed["config"], ...peers: Server[]) {
  const local = page.resources.use(await spawnPeer("Home", catalog(...peers)));
  const { url } = local.server;
  await open(page, url, { servers: [{ id: "self", url }, ...peers], config });
  await ready(page);
  return local;
}

const settingsPanel = (page: Page) => page.locator('dialog[aria-label="Settings"]:not([inert])');

export async function openSettings(page: Page) {
  const panel = settingsPanel(page);
  if (!(await panel.count())) await page.button("Settings").click();
  await expect(panel).toHaveCount(1);
  // The sheet slides in with its column; a pointer aimed mid-slide misses its row.
  await page.evaluate(settled);
  return panel;
}

/** Picks a path; a picker shows the chosen one alone until its other paths are opened. */
export async function choosePath(
  settings: Locator,
  picker: "Throughput path" | "Latency path",
  name: RegExp,
) {
  const group = settings.getByRole("group", { name: picker });
  const others = group.button("Other paths");
  if ((await others.getAttribute("aria-expanded")) === "false") {
    await others.click();
    await settings.page.evaluate(settled);
  }
  await group.getByRole("radio", { name }).click();
}

export async function closeSettings(page: Page) {
  const panel = settingsPanel(page);
  await panel.button("Close Settings").click();
  await expect(panel).toHaveCount(0);
  // The stage slides back with the column; a pointer aimed mid-slide misses its control.
  await page.evaluate(settled);
}

export async function ready(page: Page, timeout = 15_000) {
  const settings = await openSettings(page);
  await expect(settings.locator('[data-readiness="verified"]')).toBeVisible({ timeout });
  await closeSettings(page);
}

export function countWorkers(handshakes = false) {
  const workers = { total: 0, active: 0 };
  Object.assign(window, { workers });
  let failed = 0;
  if (handshakes) {
    Object.defineProperty(window, "__gmFailedHandshakes", { get: () => failed });
    if (window.WebTransport)
      window.WebTransport = class extends WebTransport {
        constructor(...args: ConstructorParameters<typeof WebTransport>) {
          super(...args);
          this.ready.catch(() => failed++);
        }
      };
  }
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      super(...args);
      workers.total++;
      workers.active++;
      if (handshakes)
        this.addEventListener("message", ({ data }) => {
          if (data?.type === "handshake" && !data.opened) failed++;
        });
    }
    override terminate() {
      this.terminate = NativeWorker.prototype.terminate;
      workers.active--;
      super.terminate();
    }
  };
}

export async function countSaves(page: Page) {
  await page.evaluate(() => {
    Object.assign(window, { saves: 0 });
    new BroadcastChannel("graphite-meter-history").onmessage = () => (window as any).saves++;
  });
  return () => page.evaluate<number>(() => (window as any).saves);
}

export const runButton = (page: Page, name: string | RegExp) => page.button(name);

export const phase = (page: Page, name: string) => page.locator(`#console[data-phase="${name}"]`);

export async function run(page: Page, timeout = 20_000) {
  const startedAt = Date.now();
  await runButton(page, /^(Start test|Run again)$/).click();
  const saved = await savedResult(page, startedAt, timeout);
  await expect(page.locator('#console[data-phase="complete"]')).toHaveCount(1);
  return saved;
}

export async function savedResult(page: Page, after = 0, timeout = 10_000) {
  let record: HistoryRecord | undefined;
  await expect
    .poll(
      async () => {
        record = await page.evaluate(readLatest, HISTORY_DB);
        return (record?.completedAt ?? -1) >= after;
      },
      { timeout },
    )
    .toBe(true);
  const config = await page.evaluate(
    () => JSON.parse(localStorage.getItem("graphite-meter:v1")!).config,
  );
  expect(incoherence(record!.result, plansOf(config))).toEqual([]);
  // History views have no stage track; the live view must show what was saved, as the grid judges it.
  const { columns } = grid(record!.result);
  const switches = page.getByRole("switch", { name: / stage/ });
  await expect
    .poll(async () => {
      const chips = await switches.all((items: HTMLElement[]) =>
        Object.fromEntries(items.map((item) => [item.dataset.tone, [...item.classList]])),
      );
      return STAGES.filter((stage) => {
        const status = columns[stage];
        return (
          status !== "skipped" &&
          chips[stage] &&
          !chips[stage].includes(`chip--${status === "unreached" ? "pending" : status}`)
        );
      });
    })
    .toEqual([]);
  return record!;
}

export async function readLatest(schema: typeof HISTORY_DB) {
  if (!(await indexedDB.databases()).some((db) => db.name === schema.name)) return undefined;
  return new Promise<HistoryRecord | undefined>((resolve, reject) => {
    const request = indexedDB.open(schema.name);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const store = db.transaction(schema.resultsStore).objectStore(schema.resultsStore);
      const latest = store.index(schema.completedAtIndex).openCursor(null, "prev");
      latest.onsuccess = () => resolve(latest.result?.value);
      latest.onerror = () => reject(latest.error);
      db.close();
    };
  });
}
