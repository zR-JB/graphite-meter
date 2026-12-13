import { expect as bunExpect, test as bunTest } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { browser, freshBrowser, openDriver, type Driver } from "./browsers";
import { artifacts } from "./servers";

export { browser };

type Name = string | RegExp;
type Step =
  | { kind: "css"; value: string; text?: Name }
  | { kind: "role"; role: string; name?: Name; exact?: boolean }
  | { kind: "nth"; index: number };
interface ElementState {
  text: string;
  value?: string;
  disabled: boolean;
  focused: boolean;
  visible: boolean;
  attrs: Record<string, string>;
}

// JSON is already a valid JavaScript expression for CDP evaluation.
const encode = (value: unknown) =>
  JSON.stringify(value, (_key, item) =>
    item instanceof RegExp ? { source: item.source, flags: item.flags } : item,
  ) ?? "undefined";

// Serialized into the page; names follow accname closely enough to skip aria-hidden text.
function resolveSteps(steps: Step[]): Element[] {
  const norm = (value: unknown) =>
    String(value ?? "")
      .replace(/\s+/g, " ")
      .trim();
  const match = (actual: unknown, wanted: any, exact = false) =>
    typeof wanted === "string"
      ? exact
        ? norm(actual) === wanted
        : norm(actual).includes(wanted)
      : new RegExp(wanted.source, wanted.flags).test(norm(actual));
  const hidden = (el: Element) =>
    !el.checkVisibility({ visibilityProperty: true }) || !!el.closest('[aria-hidden="true"]');
  const text = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return (node as Text).data;
    if (!(node instanceof Element) || /^(SCRIPT|STYLE)$/.test(node.tagName)) return "";
    const style = getComputedStyle(node);
    if (node.ariaHidden === "true" || style.display === "none") return "";
    const own = node.ariaLabel || [...node.childNodes].map(text).join("");
    return style.display.startsWith("inline") ? own : ` ${own} `;
  };
  const implicit: Record<string, string> = {
    BUTTON: "button",
    DIALOG: "dialog",
    FIELDSET: "group",
    SELECT: "combobox",
    SUMMARY: "button",
  };
  const inputs: Record<string, string> = {
    button: "button",
    checkbox: "checkbox",
    hidden: "",
    radio: "radio",
    submit: "button",
  };
  const role = (el: Element) => {
    const explicit = el.getAttribute("role")?.split(" ")[0];
    if (explicit) return explicit;
    if (/^H[1-6]$/.test(el.tagName)) return "heading";
    if (el.tagName === "A") return el.hasAttribute("href") ? "link" : "";
    if (el instanceof HTMLInputElement) return inputs[el.type] ?? "textbox";
    if (el.tagName === "SECTION") return el.ariaLabel ? "region" : "";
    return implicit[el.tagName] ?? "";
  };
  const fromContent =
    /^(button|cell|checkbox|heading|link|menuitem|option|radio|switch|tab|tooltip)$/;
  const name = (el: Element) => {
    const ids = el.getAttribute("aria-labelledby")?.split(/\s+/);
    if (ids)
      return ids
        .map((id) => document.getElementById(id))
        .map((target) => (target ? text(target) : ""))
        .join(" ");
    if (el.ariaLabel) return el.ariaLabel;
    const legend = el.tagName === "FIELDSET" && el.querySelector("legend");
    if (legend) return text(legend);
    const labels = (el as HTMLInputElement).labels;
    if (labels?.length) return [...labels].map(text).join(" ");
    const content = fromContent.test(role(el)) && text(el);
    if (content && norm(content)) return content;
    return el.getAttribute("title") ?? "";
  };
  const within = (roots: Element[], keep: (el: Element) => boolean) =>
    roots.flatMap((root) =>
      [...root.querySelectorAll("*")].filter((el) => keep(el) && !hidden(el)),
    );
  let nodes: Element[] = [document.documentElement];
  for (const step of steps) {
    if (step.kind === "css")
      nodes = nodes
        .flatMap((root) => [...root.querySelectorAll(step.value)])
        .filter((el) => step.text === undefined || match(el.textContent, step.text));
    else if (step.kind === "role")
      nodes = within(
        nodes,
        (el) =>
          role(el) === step.role &&
          (step.name === undefined || match(name(el), step.name, step.exact)),
      );
    else nodes = nodes.slice(step.index, step.index + 1);
  }
  return nodes;
}

function reportPolicyViolations() {
  document.addEventListener("securitypolicyviolation", (event) =>
    console.error(`CSP violation: ${event.effectiveDirective} ${event.blockedURI}`),
  );
}

/** Every page: the last clicks and their targets, and where the pointer last moved, so a dead click or hover shows where it was. */
function recordClicks() {
  const clicks: string[] = [];
  const pointer = { x: -1, y: -1, over: "" };
  Object.assign(window, { clicks, pointer });
  document.addEventListener(
    "pointermove",
    ({ clientX, clientY, target, pointerType }) => {
      const node = target as Element;
      pointer.x = clientX;
      pointer.y = clientY;
      pointer.over = `#${node.tagName}.${String(node.className).split(" ")[0]} (${pointerType})`;
    },
    true,
  );
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target as Element | null;
      const name = target?.closest("button")?.textContent?.trim().slice(0, 40);
      clicks.push(
        `${Math.round(performance.now())} ms ${target?.tagName ?? "?"}${name ? ` "${name}"` : ""}`,
      );
      clicks.splice(0, clicks.length - 5);
    },
    true,
  );
}

/** Every page: no readout ever shows NaN or Infinity, and the dial moves while a transfer shows a rate. */
function watchDisplay() {
  const TRANSFER = ["download", "upload", "bidirectional"];
  let reported = false;
  let phase = "";
  const readouts = new Set<string>();
  const needles = new Set<string>();
  const report = (message: string) => {
    if (reported) return;
    reported = true;
    console.error(message);
  };
  const settleTransfer = () => {
    // A steady rate may hold the needle; a changing readout with a still needle means it is stuck.
    if (TRANSFER.includes(phase) && readouts.size >= 3 && needles.size < 2)
      report(`dial indicator did not move during ${phase}`);
    readouts.clear();
    needles.clear();
  };
  const sample = () => {
    const app = document.querySelector("#console");
    if (!app) return;
    const markup = app.outerHTML;
    const bad = /\b(NaN|Infinity)\b/.exec(markup);
    if (bad) {
      const at = bad.index;
      report(`page shows ${bad[0]}: ${markup.slice(Math.max(0, at - 120), at + 40)}`);
    }
    const next = app.getAttribute("data-phase") ?? "";
    if (next !== phase) {
      settleTransfer();
      phase = next;
    }
    // A hidden page runs no frames, so only a visible needle can be judged.
    if (!TRANSFER.includes(phase) || document.hidden) return;
    const readout = document.querySelector(".gauge-value")?.textContent ?? "";
    if (!/\d/.test(readout)) return;
    readouts.add(readout);
    const head = document.querySelector(".live-head");
    needles.add(head ? getComputedStyle(head).transform : "");
  };
  Object.assign(window, { __gmCheckDisplay: sample });
  setInterval(sample, 100);
}

function recordStorage() {
  const opens: StorageState["opens"] = [];
  const lifecycle: string[] = [];
  const at = () => `${Math.round(performance.now())} ms`;
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (...args: [string, number?]) {
    const request = open.apply(this, args);
    const [name, version] = args;
    const entry = { name, version, events: [`opened at ${at()}`] };
    opens.push(entry);
    for (const type of ["blocked", "upgradeneeded", "success", "error"])
      request.addEventListener(type, (event) => {
        const from = "oldVersion" in event ? ` from v${event.oldVersion}` : "";
        const error = type === "error" ? ` ${request.error?.name}` : "";
        entry.events.push(`${type}${from}${error} at ${at()}`);
      });
    return request;
  };
  for (const type of ["visibilitychange", "freeze", "resume", "pagehide", "pageshow"])
    document.addEventListener(type, () =>
      lifecycle.push(`${type} ${document.visibilityState} at ${at()}`),
    );
  Object.assign(window, { __gmStorage: { opens, lifecycle } });
}

export interface StorageState {
  visibility: DocumentVisibilityState;
  databases: IDBDatabaseInfo[];
  opens: { name: string; version?: number; events: string[] }[];
  lifecycle: string[];
}

function firstElement(elements: Element[]) {
  if (!elements[0]) throw new Error("no element");
  return elements[0];
}

async function retry<T>(check: () => Promise<T>, timeout = 5000) {
  const end = Date.now() + timeout;
  while (true) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= end) throw error;
      await Bun.sleep(40);
    }
  }
}

export class Locator {
  constructor(
    readonly page: Page,
    readonly steps: Step[],
  ) {}
  private with(step: Step) {
    return new Locator(this.page, [...this.steps, step]);
  }
  locator(value: string, options: { hasText?: Name } = {}) {
    return this.with({ kind: "css", value, text: options.hasText });
  }
  getByRole(role: string, options: { name?: Name; exact?: boolean } = {}) {
    return this.with({ kind: "role", role, ...options });
  }
  button(name: Name) {
    return this.getByRole("button", { name, exact: true });
  }
  nth(index: number) {
    return this.with({ kind: "nth", index });
  }
  all<T>(fn: (elements: any[], arg?: any) => T, arg?: unknown) {
    return this.page.evaluate<T>(
      `(${fn})(window.__gmResolve(${encode(this.steps)}), ${encode(arg)})`,
    );
  }
  evaluate<T>(fn: (element: any, arg?: any) => T, arg?: unknown): Promise<T> {
    const elements = `window.__gmResolve(${encode(this.steps)})`;
    return this.page.evaluate<T>(`(${fn})((${firstElement})(${elements}), ${encode(arg)})`);
  }
  count() {
    return this.all((els) => els.length);
  }
  state(): Promise<ElementState[]> {
    return this.all((elements: HTMLInputElement[]) =>
      elements.map((el) => ({
        text: el.textContent ?? "",
        value: el.value,
        disabled: el.disabled || el.ariaDisabled === "true",
        focused: document.activeElement === el,
        visible: el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length > 0,
        attrs: Object.fromEntries([...el.attributes].map((attr) => [attr.name, attr.value])),
      })),
    );
  }
  async click() {
    const point = await retry(async () => {
      const target = await this.evaluate(async (el: HTMLButtonElement) => {
        if (document.hidden) return null;
        await document.fonts.ready;
        el.scrollIntoView({ block: "center", inline: "center" });
        const before = el.getBoundingClientRect();
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const box = el.getBoundingClientRect();
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        const hit = document.elementFromPoint(x, y);
        const covered = !hit || !(el.contains(hit) || hit.contains(el));
        const moved = x !== before.x + before.width / 2 || y !== before.y + before.height / 2;
        // A blocked control ignores clicks without being disabled.
        const disabled = el.disabled || el.ariaDisabled === "true";
        if (!box.width || !box.height || moved || disabled || covered)
          throw new Error(`not actionable: ${hit?.outerHTML.slice(0, 120)}`);
        return { x, y };
      });
      if (target) return target;
      await this.page.activate();
      throw new Error("waiting for the tab to be visible");
    }).catch((error) => {
      throw new Error(`${error.message} for ${JSON.stringify(this.steps)}`);
    });
    await this.page.click(point.x, point.y);
  }
  async hover() {
    const point = await this.evaluate(async (el: Element) => {
      await document.fonts.ready;
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await this.page.hover(point.x, point.y);
    return point;
  }
  focus() {
    return this.evaluate((el: HTMLElement) => el.focus());
  }
  fill(value: string) {
    return this.evaluate((el, text) => {
      el.focus();
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  }
  textContent() {
    return this.all(([el]: Element[]) => el?.textContent ?? null);
  }
  getAttribute(name: string) {
    return this.all(([el]: Element[], name) => el?.getAttribute(name) ?? null, name);
  }
}

/** Browser work that never answers fails with its name and the page state, before the test timeout hides both. */
export function within<T>(
  label: string,
  work: Promise<T>,
  ms = 30_000,
  explain?: () => Promise<unknown>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(async () => {
      const state = explain
        ? await Promise.try(explain).then(
            (state) => `; page ${JSON.stringify(state)}`,
            (error) => `; page state unknown: ${error.message}`,
          )
        : "";
      reject(new Error(`${label} did not answer within ${ms / 1000} s${state}`));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export class Page {
  readonly resources = new AsyncDisposableStack();
  readonly errors: string[] = [];
  readonly console: string[] = [];
  private driver: Promise<Driver> | undefined;
  private closed = false;
  constructor(private readonly options: { monitorDisplay?: boolean } = {}) {}
  private init() {
    if (this.closed) return Promise.reject(new Error("the page is closed"));
    this.driver ??= this.prepare();
    return this.driver;
  }
  private prepare() {
    const opening = (async () => {
      const driver = await openDriver({
        console: (type, line) => {
          this.console.push(`${type}: ${line}`);
          if (type === "error") this.errors.push(`console.error: ${line}`);
        },
        exception: (text) => this.errors.push(text),
      });
      try {
        const guards = [reportPolicyViolations, recordClicks, recordStorage];
        if (this.options.monitorDisplay !== false) guards.push(watchDisplay);
        await driver.addInitScript(
          [`window.__gmResolve = ${resolveSteps}`, ...guards.map((guard) => `(${guard})()`)].join(
            ";",
          ),
        );
      } catch (error) {
        await driver.close().catch(() => {});
        throw error;
      }
      return driver;
    })();
    const prepared = within("preparing the page", opening);
    // A driver that opens after its bound has passed belongs to no test.
    prepared.catch(() =>
      opening.then(
        (driver) => driver.close(),
        () => {},
      ),
    );
    return prepared;
  }
  locator(value: string, options: { hasText?: Name } = {}) {
    return new Locator(this, []).locator(value, options);
  }
  getByRole(role: string, options: { name?: Name; exact?: boolean } = {}) {
    return new Locator(this, []).getByRole(role, options);
  }
  button(name: Name) {
    return new Locator(this, []).button(name);
  }
  /** Chrome only: the DevTools Protocol, for what no other browser offers. */
  async cdp<T = any>(method: string, params?: Record<string, unknown>) {
    const driver = await this.init();
    if (!driver.cdp) throw new Error(`${browser} has no CDP for ${method}`);
    return within(`CDP ${method}`, driver.cdp<T>(method, params));
  }
  async onCdp(event: string, listener: (event: unknown) => void) {
    const driver = await this.init();
    if (!driver.onCdp) throw new Error(`${browser} has no CDP for ${event}`);
    driver.onCdp(event, listener);
  }
  async addInitScript(fn: (arg: any) => unknown, arg?: unknown) {
    const driver = await this.init();
    await within("installing the page script", driver.addInitScript(`(${fn})(${encode(arg)})`));
  }
  async activate() {
    const driver = await this.init();
    await within("activating the tab", driver.activate(), 10_000);
  }
  async goto(url: string) {
    const driver = await this.init();
    const document = (href: string) => href.split("#")[0];
    // A same-document hash change never fires the load event navigate() awaits.
    if (
      url.includes("#") &&
      document(url) === document(await within("reading the URL", driver.url()))
    )
      await this.evaluate((href) => location.assign(href), url);
    else await within(`navigating to ${url}`, driver.navigate(url));
  }
  async reload() {
    const driver = await this.init();
    return within("reload", driver.reload());
  }
  // Input waits for the page to take it, so a stalled page names the action rather than outlasting the test.
  async click(x: number, y: number) {
    const driver = await this.init();
    await within(`click at ${x},${y}`, driver.click(x, y), 10_000);
  }
  async hover(x: number, y: number) {
    const driver = await this.init();
    await within(`pointer to ${x},${y}`, driver.hover(x, y), 10_000);
  }
  async press(key: string) {
    const driver = await this.init();
    await within(`pressing ${key}`, driver.press(key), 10_000);
  }
  async touch(phase: "start" | "move" | "end", x = 0, y = 0) {
    const driver = await this.init();
    await within(`touch ${phase}`, driver.touch(phase, x, y), 10_000);
  }
  async evaluate<T>(fn: ((arg: any) => T) | string, arg?: unknown): Promise<T> {
    const driver = await this.init();
    const source = typeof fn === "string" ? fn : `(${fn})(${encode(arg)})`;
    return within(
      `evaluate ${source.replace(/\s+/g, " ").slice(0, 80)}`,
      driver.evaluate<T>(source),
      undefined,
      () => this.storage(),
    );
  }
  // Chrome's view runs one evaluate at a time, so these go through CDP to report why another hangs.
  private async inspect<T>(expression: string): Promise<T> {
    const driver = await this.init();
    return within(
      "inspecting the page",
      Promise.try(() =>
        driver.cdp
          ? driver
              .cdp<{ result: { value: T } }>("Runtime.evaluate", {
                expression,
                awaitPromise: true,
                returnByValue: true,
              })
              .then(({ result }) => result.value)
          : driver.evaluate<T>(expression),
      ),
      5_000,
    );
  }
  storage() {
    const read = async () => ({
      visibility: document.visibilityState,
      databases: await indexedDB.databases(),
      ...(window as any).__gmStorage,
    });
    return this.inspect<StorageState>(`(${read})()`);
  }
  async setViewportSize(size: { width: number; height: number }) {
    const driver = await this.init();
    await within("resizing the page", driver.resize(size.width, size.height));
  }
  async clearStorage(origins: string[]) {
    await within("clearing storage", (await this.init()).clearStorage(origins));
  }
  async blockRequests(urls: string[]) {
    await within("blocking requests", (await this.init()).blockRequests(urls));
  }
  /** The run's visible state, for a failure message: phase, run control, blocker, gauge status and notices. */
  async summary() {
    const state = await this.evaluate(() => {
      const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, " ").trim();
      const run = document.querySelector(".run-button");
      return {
        phase: document.querySelector("#console")?.getAttribute("data-phase"),
        run: run && {
          text: text(run),
          disabled: run.getAttribute("aria-disabled"),
          busy: run.getAttribute("aria-busy"),
        },
        blocker: text(document.querySelector("#run-duration")),
        // A refused or failed start shows its reason only in the gauge's footer.
        gauge: text(document.querySelector(".gauge-footer")),
        clicks: (window as any).clicks,
        pointer: (() => {
          const { x = -1, y = -1, over } = (window as any).pointer ?? {};
          const at = document.elementFromPoint(x, y);
          return {
            over,
            at: at && `${at.tagName}.${String(at.className).split(" ")[0]}`,
            hover: matchMedia("(hover: hover)").matches,
          };
        })(),
        notices: [...document.querySelectorAll('[role="alert"], [role="status"]')]
          .filter((el) => el.checkVisibility({ visibilityProperty: true }))
          .map(text)
          .filter(Boolean)
          .slice(0, 8),
      };
    });
    const recent = [...this.errors, ...this.console].slice(-8);
    return `page state: ${JSON.stringify(state)}\nrecent console:\n${recent.join("\n")}`;
  }
  async artifact(name: string) {
    const views = artifacts("webview");
    await mkdir(views, { recursive: true });
    const stem = resolve(views, name.replace(/[^a-z0-9_-]+/gi, "-"));
    const driver = await this.init();
    const shot = await within(
      "capturing the page",
      Promise.try(() => driver.screenshot()),
      5_000,
    ).catch(() => undefined);
    if (shot) await Bun.write(`${stem}.png`, shot);
    const storage = await this.storage().then(JSON.stringify, String);
    const dom = await this.inspect("document.documentElement.outerHTML").catch(String);
    const log = [...this.errors, ...this.console].join("\n");
    await Bun.write(
      `${stem}.txt`,
      `${await this.inspect("location.href").catch(String)}\n\n${storage}\n\n${log}\n\n${dom}`,
    );
  }
  [Symbol.asyncDispose]() {
    return this.close();
  }
  /** Views of one file share storage, so a closed view's app must not outlive its test. */
  async close() {
    this.closed = true;
    const driver = await this.driver?.catch(() => undefined);
    if (driver)
      await within("leaving the page", driver.close(), 5_000).catch(async (error) => {
        if (browser === "firefox") {
          console.warn("Discarding the Firefox session:", error);
          await freshBrowser();
        }
      });
    await this.resources.disposeAsync();
  }
}

function locatorExpect(locator: Locator) {
  const assert =
    (ok: (state: ElementState[]) => boolean, message: string) =>
    (options: { timeout?: number } = {}) =>
      retry(async () => {
        const state = await locator.state();
        if (!ok(state))
          throw new Error(
            `${message}: ${JSON.stringify(locator.steps)} ${JSON.stringify(state).slice(0, 800)}`,
          );
      }, options.timeout);
  const text = (state: ElementState[]) =>
    state
      .map((el) => el.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  const same = (actual: string | undefined, wanted: Name, exact = true) =>
    typeof wanted === "string"
      ? exact
        ? actual === wanted
        : !!actual?.includes(wanted)
      : wanted.test(actual ?? "");
  return {
    toHaveCount: (count: number, options?: { timeout?: number }) =>
      retry(async () => {
        bunExpect(await locator.count(), JSON.stringify(locator.steps)).toBe(count);
      }, options?.timeout),
    toBeVisible: assert((s) => s.some((el) => el.visible), "visible"),
    toBeEnabled: assert((s) => !!s[0] && !s[0].disabled, "enabled"),
    toBeFocused: assert((s) => !!s[0]?.focused, "focused"),
    toHaveAttribute: (name: string, value: Name, options?: { timeout?: number }) =>
      assert((s) => same(s[0]?.attrs[name], value), `attribute ${name}`)(options),
    /** A list matches each element's text in order, as a list of rows reads. */
    toHaveText: (value: Name | readonly Name[], options?: { timeout?: number }) =>
      assert(
        (s) =>
          Array.isArray(value)
            ? s.length === value.length && value.every((each, i) => same(text([s[i]!]), each))
            : same(text(s), value as Name),
        "text",
      )(options),
    toContainText: (value: Name) => assert((s) => same(text(s), value, false), "contains")(),
    toHaveValue: (value: string) => assert((s) => s[0]?.value === value, `value ${value}`)(),
  };
}

const poll = (fn: () => unknown, options: { timeout?: number } = {}) =>
  new Proxy({} as any, {
    get:
      (_target, matcher) =>
      (...args: unknown[]) =>
        retry(async () => {
          (bunExpect(await fn()) as any)[matcher](...args);
        }, options.timeout),
  });

export const expect: any = Object.assign(
  (actual: unknown, message?: string) =>
    actual instanceof Locator ? locatorExpect(actual) : bunExpect(actual, message),
  { poll },
);

type TestOptions = {
  monitorDisplay?: boolean;
  timeout?: number;
  chrome?: boolean;
};
function pageTest(name: string, fn: (page: Page) => Promise<unknown>, options: TestOptions = {}) {
  const register = options.chrome && browser !== "chrome" ? bunTest.skip : bunTest;
  register(
    name,
    async () => {
      await using page = new Page(options);
      try {
        await fn(page);
        await page.evaluate("window.__gmCheckDisplay?.()").catch(() => undefined);
        if (page.errors.length) throw new Error(page.errors.join("\n"));
      } catch (error) {
        // Parallel runs drop a test's own output, so its failure carries the page state.
        const summary = await within("summarizing the page", page.summary(), 5_000).catch(String);
        if (error instanceof Error) error.message += `\n${summary}`;
        await page.artifact(name).catch(() => {});
        throw error;
      }
    },
    options.timeout,
  );
}

export const test = Object.assign(pageTest, {
  chrome: (name: string, fn: (page: Page) => Promise<unknown>, options: TestOptions = {}) =>
    pageTest(name, fn, { ...options, chrome: true }),
});

const axeSource = resolve("node_modules/axe-core/axe.min.js");
// Scope interaction waits to their surface. Live charts keep advancing during a test.
export function settled(root: Document | Element = document) {
  const finite = root
    .getAnimations({ subtree: true })
    .filter(
      (a) =>
        a.timeline === document.timeline && a.effect?.getComputedTiming().iterations !== Infinity,
    );
  return Promise.allSettled(finite.map((animation) => animation.finished));
}

export async function seriousViolations(page: Page, selector = "document") {
  if (!(await page.evaluate("typeof axe === 'object'")))
    await page.evaluate(`(() => { ${await Bun.file(axeSource).text()} })()`);
  await page.evaluate(settled);
  const context = selector === "document" ? selector : encode(selector);
  const result = await page.evaluate<{ violations: { impact: string }[] }>(
    `axe.run(${context}, { resultTypes: ["violations"], rules: { "target-size": { enabled: true } } })`,
  );
  return result.violations.filter(({ impact }) => ["critical", "serious"].includes(impact));
}
