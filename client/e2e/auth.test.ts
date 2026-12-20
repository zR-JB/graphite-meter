import {
  amsterdam,
  catalog,
  choosePath,
  frankfurt,
  home,
  latencyOnly,
  locked,
  open,
  openSettings,
  password,
  passwordHash,
  phase,
  ready,
  run,
  runButton,
  savedResult,
  type Seed,
  countWorkers,
  spawnPeer,
} from "./fleet";
import { type Locator, Page, expect, seriousViolations, test } from "./webview";

async function login(page: Page) {
  await vault(page, {});
  await signIn(page);
}

// Keep independent sign-ins out of the shared peer's per-minute password budget.
async function privatePeer(page: Page) {
  return page.resources.use(
    await spawnPeer("Private", ({ url }) => ({
      GM_ADVERTISED_NATIVE_ENDPOINTS: "http1-tls,http2,http3",
      GM_AUTH_MODE: "password",
      GM_AUTH_PUBLIC_URL: url,
      GM_AUTH_PASSWORD_HASH: passwordHash,
    })),
  ).server;
}

async function vault(page: Page, config: Seed["config"] = latencyOnly) {
  const server = await privatePeer(page);
  await open(page, `${server.url}/login`, {
    servers: [{ id: "self", url: server.url }],
    config,
  });
  return server;
}

async function signIn(page: Page, value = password) {
  const field = page.getByRole("textbox", { name: "Operator password" });
  await field.fill(value);
  await page.button("Sign in").click();
  return field;
}

test.chrome("a phone can reveal its password and submit with full touch targets", async (page) => {
  await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await page.setViewportSize({ width: 320, height: 640 });
  await vault(page);
  const targets = await page.evaluate(() =>
    [...document.querySelectorAll("button")].map((button) => {
      const { width, height } = button.getBoundingClientRect();
      return Math.min(width, height);
    }),
  );
  expect(Math.min(...targets)).toBeGreaterThanOrEqual(44);
  await page.getByRole("button", { name: "Show password" }).click();
  await expect(page.locator("#password")).toHaveAttribute("type", "text");
  await signIn(page);
  await ready(page);
});

test("a signed-in protected home runs automatic, HTTP/3 and WebTransport paths", async (page) => {
  await login(page);
  for (const [path, kind, protocol] of [
    [/^Automatic/, "fetch-stream", "http/1.1"],
    [/^HTTP\/3/, "fetch-stream", "h3"],
    [/^WebTransport/, "webtransport", "h3"],
  ] as const) {
    const settings = await openSettings(page);
    await choosePath(settings, "Throughput path", path);
    await ready(page);
    const saved = await run(page);
    expect(saved.result.multiServer.participants).toEqual(["self"]);
    expect(saved.result.multiServer.failures).toEqual([]);
    expect(saved.result.multiServer.servers[0]!.throughput.transport).toBe(kind);
    const [self] = saved.result.multiServer.servers;
    expect(self!.throughput?.browserProtocol).toBe(kind === "fetch-stream" ? protocol : undefined);
    expect(self!.throughput?.protocol).toBe(protocol === "h3" ? "http3" : "http1");
    expect(saved.result.upload?.reportedBytesPerSec).toBeGreaterThan(0);
  }
});

const feedback = (page: Page, name: string) =>
  page.locator('[aria-label="Settings"] .server-feedback', { hasText: name });

test("sign-in is accessible in both themes and keeps focus and host after a wrong password", async (page) => {
  const { url } = await vault(page);
  const theme = page.getByRole("button", { name: /^Theme:/ });
  const scheme = () => page.evaluate(() => document.documentElement.dataset.theme);
  for (const choice of ["light", "dark"]) {
    await theme.click();
    await expect.poll(scheme).toBe(choice);
    expect(await seriousViolations(page)).toEqual([]);
  }
  await page.reload();
  await expect.poll(scheme).toBe("dark");
  const field = await signIn(page, "not the password");
  await expect(page.getByRole("alert")).toContainText("Incorrect password");
  await expect(field).toBeFocused();
  await expect(page.locator("[data-host]")).toHaveText(new URL(url).host);
  await page.getByRole("button", { name: "Show password" }).click();
  await expect(field).toHaveAttribute("type", "text");
  await expect(page.getByRole("button", { name: "Hide password" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await signIn(page);
  await ready(page);
  await expect.poll(scheme).toBe("dark");
});

function observeLogout() {
  const submit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () {
    localStorage.setItem(
      "logout",
      JSON.stringify({
        workers: (window as any).workers?.active,
        scope: new FormData(this).get("scope"),
      }),
    );
    submit.call(this);
  };
}

test("signing out stops the page's workers and lands on the signed-out notice, even with a token another sign-in replaced", async (page) => {
  await page.addInitScript(countWorkers);
  await page.addInitScript(observeLogout);
  await login(page);
  const signOut = page.button("Sign out Local operator");
  await expect(signOut).toBeVisible();
  await expect.poll(() => page.evaluate<number>("window.workers.active")).toBeGreaterThan(0);
  await page.evaluate(() => {
    document.querySelector<HTMLInputElement>('form.account input[name="csrf"]')!.value = "replaced";
  });
  await signOut.click();
  await expect(page.getByRole("status")).toHaveText("You are signed out.");
  expect(await page.evaluate(() => location.search)).toBe("?reason=signed_out");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("logout")!))).toEqual({
    workers: 0,
    scope: null,
  });
});

test("sign-out asks while saving is paused or failing and proceeds after recovery", async (page) => {
  // History's writes fail, for now, as a busy disk's would: the saver keeps retrying.
  await page.addInitScript(() => {
    const state = { failing: true };
    Object.assign(window, { writes: state });
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      if (state.failing && this.name === "results") throw new DOMException("busy", "UnknownError");
      return put.apply(this, args);
    };
  });
  await vault(page);
  await signIn(page);
  const settings = await openSettings(page);
  await settings.locator("label.switch", { hasText: "Save results in this browser" }).click();
  await ready(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "complete")).toHaveCount(1, { timeout: 20_000 });
  const signOut = page.button("Sign out Local operator");
  const stay = async () => {
    const ask = page.getByRole("alertdialog", { name: "Sign out without saving?" });
    await signOut.click();
    await expect(ask).toBeVisible({ timeout: 10_000 });
    await ask.button("Stay signed in").click();
    await expect(ask).toHaveCount(0);
  };
  await stay();
  await page.button(/start over$/).click();
  await page.getByRole("alertdialog").button("Enable history").click();
  await stay();
  // Storage recovers and the result saves; Sign out works again.
  await page.evaluate(() => {
    (window as any).writes.failing = false;
    window.dispatchEvent(new Event("online"));
  });
  await savedResult(page);
  await signOut.click();
  await expect(page.getByRole("status")).toHaveText("You are signed out.");
});

test("the session recovers online without moving Settings under the pointer", async (page) => {
  await page.addInitScript(() => {
    const state = { unreachable: true, refused: 0 };
    Object.assign(window, { state });
    const original = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!state.unreachable || new URL(String(input), location.href).pathname !== "/auth/session")
        return original(input, init);
      state.refused++;
      return Promise.reject(new TypeError("Failed to fetch"));
    }) as typeof fetch;
  });
  await vault(page);
  await signIn(page);
  await expect.poll(() => page.evaluate(() => (window as any).state.refused)).toBeGreaterThan(0);
  const signOut = page.button("Sign out Local operator");
  await expect(signOut).toHaveCount(0);
  const settings = page.button("Settings");
  const { x, y } = await settings.hover();
  await page.evaluate(() => {
    (window as any).state.unreachable = false;
    window.dispatchEvent(new Event("online"));
  });
  await expect(signOut).toBeVisible();
  await page.click(x, y);
  await expect(settings).toHaveAttribute("aria-expanded", "true");
});

test("signing out everywhere confirms both the scope and leaving a deleted result", async (page) => {
  await page.addInitScript(observeLogout);
  await vault(page);
  await signIn(page);
  await ready(page);
  await run(page);
  await page.button("History").click();
  await page.locator(".result-row").click();
  await page.button("Delete this result").click();
  await page.getByRole("alertdialog").button("Delete result").click();
  await expect(page.getByRole("heading", { name: "No saved results" })).toBeVisible();
  await page.button("Close History").click();

  const everywhere = page.button("Sign out Local operator everywhere");
  const confirm = page.getByRole("alertdialog", { name: "Sign out everywhere?" });
  await everywhere.click();
  await confirm.button("Stay signed in").click();
  expect(await page.evaluate(() => localStorage.getItem("logout"))).toBeNull();
  await everywhere.click();
  await confirm.button("Sign out everywhere").click();
  const ask = page.getByRole("alertdialog", { name: "Sign out without saving?" });
  await ask.button("Sign out").click();
  await expect(page.getByRole("status")).toHaveText("You are signed out.");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("logout")!))).toEqual({
    scope: "all",
  });
});

test("an HTTP interface explains a protected HTTPS refusal", async (page) => {
  const refusal = await fetch(`${locked.url}/preflight`, {
    headers: { Origin: home.http },
    tls: { rejectUnauthorized: false },
  });
  expect(refusal.status).toBe(403);
  expect(refusal.headers.get("Graphite-Meter-Auth")).toBe("required");
  expect(refusal.headers.get("Access-Control-Allow-Origin")).toBeNull();
  await page.addInitScript((unmarked) => {
    const original = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href);
      return url.pathname === "/preflight" && url.origin === unmarked
        ? Promise.resolve(new Response(null, { status: 403 }))
        : original(input, init);
    }) as typeof fetch;
  }, amsterdam.url);
  const servers = [{ id: "self", url: home.http }, frankfurt, amsterdam, locked];
  await open(page, home.http, { servers });
  const settings = await openSettings(page);
  await expect(feedback(page, "Private")).toContainText(
    "If it requires sign-in, open this interface over HTTPS",
  );
  await expect(settings.getByRole("button", { name: "Retry Private" })).toBeVisible();
  await expect(settings.button(/^Sign in/)).toHaveCount(0);
  await expect(feedback(page, "Amsterdam")).toContainText("Could not check the connection");
  await expect(settings.locator('.server-status[data-state="verified"]')).toHaveCount(2, {
    timeout: 15_000,
  });
});

async function startApproval(page: Page) {
  await openSettings(page);
  const row = feedback(page, "Private");
  const signInButton = row.button(/^Sign in( again)? to Private$/);
  await signInButton.click();
  const link = row.getByRole("link", { name: "Open sign-in page" });
  return { row, link, signInButton };
}

async function denied(page: Page, status: number) {
  await page.addInitScript(
    ({ peer, status }) => {
      window.open = () => null;
      const original = window.fetch.bind(window);
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href);
        return url.origin === peer && url.pathname === "/auth/browser/token"
          ? Promise.resolve(new Response(null, { status }))
          : original(input, init);
      }) as typeof fetch;
    },
    { peer: locked.url, status },
  );
  await open(page, home.url, { servers: [home, locked] });
  return startApproval(page);
}

test("a full remote sign-in offers renewal instead of an approval link", async (page) => {
  const { row, link, signInButton } = await denied(page, 429);
  const renewal = row.getByRole("link", { name: "Renew your sign-in at Private" });
  await expect(renewal).toHaveAttribute("href", `${locked.url}/login`);
  await expect(renewal).toHaveAttribute("rel", "noopener noreferrer");
  await expect(link).toHaveCount(0);
  await row.getByRole("button", { name: "Cancel sign-in" }).click();
  await expect(renewal).toHaveCount(0);
  await expect(signInButton).toBeEnabled();
});

test("a failed approval offers only a new sign-in", async (page) => {
  const { row } = await denied(page, 410);
  await expect(row.button("Sign in again to Private")).toBeEnabled();
  await expect(row).toContainText("The approval's answer was lost on the way. Sign in again.");
  await expect(row.getByRole("link")).toHaveCount(0);
  await expect(row.locator(".approval-code")).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Cancel sign-in" })).toHaveCount(0);
});

test.chrome("peer sign-in opens an isolated popup from the user click", async (page) => {
  await page.addInitScript(() => {
    const open = window.open.bind(window);
    const evidence = { active: false, isolated: false, calls: 0 };
    Object.assign(window, { evidence });
    window.open = (...args) => {
      evidence.active = navigator.userActivation.isActive;
      evidence.calls++;
      const popup = open(...args);
      queueMicrotask(() => (evidence.isolated = popup?.opener === null));
      return popup;
    };
  });
  await open(page, home.url, { servers: [home, locked] });
  const { row, link } = await startApproval(page);
  await expect(link).toBeVisible();
  const challenge = new URL((await link.getAttribute("href"))!).searchParams;
  const popups = async () =>
    (await page.cdp("Target.getTargets")).targetInfos.filter(
      (target: { url: string }) =>
        target.url.startsWith(locked.url) && target.url.includes(challenge.get("challenge")!),
    );
  try {
    await expect.poll(async () => (await popups()).length).toBe(1);
    expect(await page.evaluate(() => (window as any).evidence)).toEqual({
      active: true,
      isolated: true,
      calls: 1,
    });
    await row.getByRole("button", { name: "Cancel sign-in" }).click();
    await expect(link).toHaveCount(0);
  } finally {
    for (const { targetId } of await popups()) await page.cdp("Target.closeTarget", { targetId });
  }
});

async function grantPage(page: Page, config?: Seed["config"]) {
  const peer = await privatePeer(page);
  const { url } = page.resources.use(await spawnPeer("Home", catalog(peer))).server;
  await page.addInitScript(() => (window.open = () => null));
  await open(page, url, { servers: [{ id: "self", url }, peer], config });
  return { peer, url };
}

async function approve(row: Locator, approval: Page, origin: string) {
  const link = row.getByRole("link", { name: "Open sign-in page" });
  await expect(link).toBeVisible();
  const code = await row.locator(".approval-code strong").textContent();
  expect(code).toMatch(/^[A-Z2-7]{8}$/);
  await approval.goto((await link.getAttribute("href"))!);
  await signIn(approval);
  await expect(approval.locator("main")).toContainText(origin);
  await expect(approval.locator("main")).toContainText(code!);
  await approval.getByRole("button", { name: "Approve this client" }).click();
  await expect(approval.locator("main.completion")).toBeVisible();
}

test.chrome(
  "a protected WebSocket peer approved through the sign-in link joins a run",
  async (page) => {
    const { peer, url } = await grantPage(page);
    await page.cdp("Network.setCookieControls", {
      enableThirdPartyCookieRestriction: true,
      disableThirdPartyCookieMetadata: true,
      disableThirdPartyCookieHeuristics: true,
    });
    const { row, link, signInButton } = await startApproval(page);
    await expect(link).toBeVisible();
    const canceled = await link.getAttribute("href");
    await row.getByRole("button", { name: "Cancel sign-in" }).click();
    await signInButton.click();
    await expect(link).toBeVisible();
    expect(await link.getAttribute("href")).not.toBe(canceled);
    await page.evaluate((origin) => {
      const original = window.fetch.bind(window);
      let outage = true;
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href);
        const granted = new Headers(init?.headers).has("Authorization");
        if (!outage || url.origin !== origin || !granted) return original(input, init);
        outage = false;
        return Promise.resolve(new Response(null, { status: 503 }));
      }) as typeof fetch;
    }, peer.url);
    {
      await using approval = new Page();
      await approve(row, approval, url);
    }
    const retry = row.getByRole("button", { name: "Retry Private" });
    await expect(retry).toBeVisible({ timeout: 10_000 });
    await expect(signInButton).toHaveCount(0);
    await retry.click();
    await expect(row).toHaveCount(0);
    await ready(page);
    await page.cdp("Network.clearBrowserCookies");
    const saved = await run(page);
    expect(saved.result.multiServer.participants).toEqual(["self", peer.id]);
    expect(saved.result.multiServer.failures).toEqual([]);
    expect(JSON.stringify(saved)).not.toContain("Bearer");
  },
);

test("a peer grant revoked mid-run ends in the sign-in state", async (page) => {
  const { peer, url } = await grantPage(page, {
    // Wherever the revocation lands, an interval before or after it spans the 800 ms evidence floor; 1.5 s left neither.
    duration: { downloadMs: 3000 },
  });
  const { row, signInButton } = await startApproval(page);
  {
    await using approval = new Page();
    await approve(row, approval, url);
    await page.activate();
    await ready(page);
    await runButton(page, "Start test").click();
    await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
    await approval.evaluate(async () => {
      const { csrf } = await (await fetch("/auth/session")).json();
      const body = new URLSearchParams({ csrf, scope: "all" });
      await fetch("/auth/logout", { method: "POST", body });
    });
  }
  const saved = await savedResult(page, 0, 20_000);
  expect(saved.result.outcome).toBe("partial");
  const revoked = saved.result.multiServer.failures.find(
    (failure) => failure.scope === "throughput",
  );
  expect(revoked).toMatchObject({
    serverId: peer.id,
    reason: "sign-in-required",
  });
  await expect(phase(page, "complete")).toHaveCount(1);
  await openSettings(page);
  await expect(signInButton).toBeVisible();
});
