import {
  catalog,
  choosePath,
  latencyOnly,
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

test("a signed-in protected home runs HTTP/3 and WebTransport paths", async (page) => {
  await login(page);
  for (const [path, transport] of [
    [/^HTTP\/3/, "fetch-stream"],
    [/^WebTransport/, "webtransport"],
  ] as const) {
    const settings = await openSettings(page);
    await choosePath(settings, "Throughput path", path);
    await ready(page);
    const saved = await run(page);
    expect(saved.result.multiServer.participants).toEqual(["self"]);
    expect(saved.result.multiServer.failures).toEqual([]);
    const { throughput } = saved.result.multiServer.servers[0]!;
    expect(throughput).toMatchObject({ transport, protocol: "http3" });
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

async function startApproval(page: Page) {
  await openSettings(page);
  const row = feedback(page, "Private");
  const signInButton = row.button(/^Sign in( again)? to Private$/);
  await signInButton.click();
  const link = row.getByRole("link", { name: "Open sign-in page" });
  return { row, link, signInButton };
}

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
