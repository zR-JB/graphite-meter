// Tooltips by delegation, one at a time: `ref={tip(() => text)}`; a resting hand opens one, a sweep never does.
import { nextFrame, pageMs } from "../../lib/frame";
import { effect, onCleanup } from "../../lib/signal";

type Kind = "tip" | "term" | "clip";
type Text = string | (() => string);
interface Entry {
  node: HTMLElement;
  text?: string;
  explains: boolean;
  kind: Kind;
}

const ACTIONABLE =
  "button, a, label, input, select, textarea, summary, [role='switch'], [role='tab']";
const REST_PX = 8;
const REST_MS = 650;
const TERM_REST_MS = 450;
const WARM_REST_MS = 200;
const WARM_MS = 600;
const CLOSE_MS = 150;
const LONG_PRESS_MS = 450;
/** A finger that drifts further is scrolling, not pressing. */
const SLOP_PX = 10;
const GAP_PX = 8;

const entries = new WeakMap<Element, Entry>();
let ids = 0;

/** A plain tip for a control or label; the getter may change while it shows. */
export const tip =
  (text: Text, kind: Kind = "tip") =>
  (node: HTMLElement) => {
    const update = register(node, kind);
    if (typeof text === "string") update(text);
    else effect(() => update(text()));
  };

/** Jargon: a quiet mark, a shorter rest, and a click or tap opens it outright. */
export const term = (text: Text) => tip(text, "term");

export const keyHint = (key: string, acts = true) => (acts ? ` (${key})` : "");

function attach(entry: Entry) {
  const { node } = entry;
  entries.set(node, entry);
  onCleanup(() => {
    entries.delete(node);
    if (rest?.node === node) cancelRest();
    if (press?.node === node) endPress();
    if (clicked === node) clicked = null;
    if (open?.node === node) hide();
  });
}

function register(node: HTMLElement, kind: Kind) {
  const actionable = node.matches(ACTIONABLE);
  const entry = { node, kind, text: "", explains: kind !== "clip" && !actionable };
  attach(entry);
  // Only remove a tab stop the tip itself gave this word.
  let gave = false;
  return (text: string) => {
    if (entry.text === text) return;
    const wasShown = !!entry.text;
    entry.text = text;
    if (open?.node === node) {
      if (!text) hide();
      else {
        write(open.bubble, text);
        if (open.bubble.matches(":popover-open")) place(open);
      }
    }
    if (actionable || wasShown === !!text) return;
    if (text) node.dataset.tip = kind === "term" ? "term" : "";
    else delete node.dataset.tip;
    queueMicrotask(() => {
      if (!!entry.text === gave) return;
      if (gave) node.removeAttribute("tabindex");
      else if (!node.closest(ACTIONABLE) && !node.hasAttribute("tabindex"))
        node.tabIndex = node.closest("[data-tip-group]") ? -1 : 0;
      else return;
      gave = !gave;
    });
  };
}

interface Open {
  node: HTMLElement;
  bubble: HTMLDivElement;
  pinned: boolean;
  closing?: number;
  /** Keyboard focus opened it: it stays beside its word while the page scrolls. */
  keyboard: boolean;
  describedBy: string | null;
  remove(): void;
}

const fading = new WeakMap<HTMLElement, Open>();
let open: Open | null = null;
let coolUntil = 0;
let rest: { node: HTMLElement; x: number; y: number; timer: number } | null = null;
/** A click answers the pointer: a control's tip waits until the pointer leaves it and comes back. */
let clicked: HTMLElement | null = null;
/** A finger or long-pressing mouse, until it lifts or drifts away. */
let press: { node: HTMLElement; x: number; y: number; timer: number; opened: boolean } | null =
  null;
let lastPointer = "";

let anchoring: boolean | undefined;
const anchored = () => (anchoring ??= CSS.supports("position-area", "block-start"));
const explainOnClick = () => document.documentElement.dataset.explanations === "click";
const warm = () => !!open || pageMs() < coolUntil;

/** A plot's reading just closed: the next tip nearby answers a short rest. */
export const warmTips = () => {
  coolUntil = pageMs() + WARM_MS;
};

/** The explained element at or above `target`; cut text yields to an element around it that explains itself. */
function find(target: EventTarget | null): Entry | null {
  let cut: Entry | null = null;
  for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
    const entry = entries.get(node);
    if (!entry || entry.text === "") continue;
    if (entry.kind !== "clip") return entry;
    cut ??= entry;
  }
  return cut;
}

/** Jargon and stand-alone facts answer a click or tap; a control does its job and explains on a rest. */
const asks = ({ node, kind }: Entry) => kind === "term" || !node.closest(ACTIONABLE);

/** A multi-line tip is an explainer: its first line titles the rest; a tab splits a line into an aligned pair. */
function write(bubble: HTMLElement, text: string): void {
  bubble.toggleAttribute("data-titled", text.includes("\n"));
  if (!text.includes("\t")) {
    bubble.textContent = text;
    return;
  }
  bubble.replaceChildren(
    ...text.split("\n").map((line) => {
      const row = document.createElement("div");
      const [label, value] = line.split("\t");
      if (value === undefined) row.textContent = line;
      else {
        row.className = "inspect-row";
        for (const part of [label!, value])
          row.append(Object.assign(document.createElement("span"), { textContent: part }));
      }
      return row;
    }),
  );
}

/** Without anchor positioning (or if an anchored bubble still overlaps its trigger), place above or below in JS. */
function place({ node, bubble }: Open): void {
  const at = node.getBoundingClientRect();
  const rect = bubble.getBoundingClientRect();
  const overlaps =
    rect.width > 0 &&
    rect.height > 0 &&
    rect.left < at.right &&
    rect.right > at.left &&
    rect.top < at.bottom &&
    rect.bottom > at.top;
  if (!anchored() || overlaps) {
    if (overlaps) bubble.style.setProperty("position-area", "none");
    const { offsetWidth: width, offsetHeight: height } = bubble;
    const above = at.top - height - GAP_PX >= GAP_PX;
    bubble.style.top = `${above ? at.top - height - GAP_PX : at.bottom + GAP_PX}px`;
    bubble.style.left = `${Math.max(GAP_PX, Math.min(at.left + at.width / 2 - width / 2, innerWidth - width - GAP_PX))}px`;
  }
}

function show(entry: Entry, pinned = false, keyboard = false): void {
  const { node } = entry;
  const text = entry.text ?? clippedText(node);
  cancelRest();
  if (!text || open?.node === node || !node.isConnected) return;
  const instant = warm();
  hide();
  const id = `gm-tt-${++ids}`;
  const bubble = document.createElement("div");
  bubble.className = "tooltip";
  bubble.id = id;
  bubble.popover = "manual";
  bubble.setAttribute("role", "tooltip");
  bubble.style.setProperty("position-anchor", `--${id}`);
  // Preserve the trigger's own popover anchor through the tip's fade.
  fading.get(node)?.remove();
  const previous = node.style.getPropertyValue("anchor-name");
  const names = getComputedStyle(node).getPropertyValue("anchor-name");
  node.style.setProperty(
    "anchor-name",
    names && names !== "none" ? `${names}, --${id}` : `--${id}`,
  );
  if (instant) bubble.dataset.show = "true";
  const describedBy = node.getAttribute("aria-describedby");
  // A tip that only repeats the name would be read twice.
  if (text !== node.ariaLabel)
    node.setAttribute("aria-describedby", describedBy ? `${describedBy} ${id}` : id);
  // A pinned tip takes the tap or click that closes it, so it never lands on what lies beneath.
  if (pinned) {
    bubble.style.pointerEvents = "auto";
    bubble.addEventListener("click", hide);
  }
  const remove = () => {
    if (fading.get(node) !== current) return;
    fading.delete(node);
    bubble.remove();
    node.style.setProperty("anchor-name", previous);
  };
  const current: Open = { node, bubble, pinned, keyboard, describedBy, remove };
  open = current;
  write(bubble, text);
  document.body.append(bubble);
  // A tip asked for inside another popover's show steps would throw there, so it shows in the next task.
  setTimeout(() => {
    if (open !== current || !bubble.isConnected) return;
    bubble.showPopover();
    place(current);
    if (!instant)
      nextFrame(() => {
        if (open === current) bubble.dataset.show = "true";
      });
  });
}

function hide(): void {
  cancelRest();
  dismiss();
}

function dismiss(): void {
  const current = open;
  if (!current) return;
  clearTimeout(current.closing);
  open = null;
  warmTips();
  const { node, bubble, describedBy } = current;
  if (describedBy === null) node.removeAttribute("aria-describedby");
  else node.setAttribute("aria-describedby", describedBy);
  bubble.removeAttribute("role");
  bubble.setAttribute("aria-hidden", "true");
  bubble.style.pointerEvents = "none";
  bubble.dataset.show = "false";
  fading.set(node, current);
  void Promise.allSettled(bubble.getAnimations().map((animation) => animation.finished)).then(
    current.remove,
  );
}

function cancelRest(): void {
  if (rest) clearTimeout(rest.timer);
  rest = null;
}

function endPress(): void {
  if (press) clearTimeout(press.timer);
  press = null;
}

// Mouse and pen hover; a finger never does. Decided per event: hover media queries misreport too often.
const hovers = (event: PointerEvent) => event.pointerType !== "touch";

/** Hover intent: only a hand that stays near one point opens the tip; a sweep keeps moving it, a drag never counts. */
function settle(event: PointerEvent): void {
  if (!hovers(event) || event.buttons) return;
  const entry = find(event.target);
  if (!entry || (entry.explains && explainOnClick())) return;
  const { node } = entry;
  if (open?.node === node || clicked === node) return;
  const { clientX: x, clientY: y } = event;
  if (rest?.node === node && Math.hypot(x - rest.x, y - rest.y) <= REST_PX) return;
  cancelRest();
  const wait = warm() ? WARM_REST_MS : entry.kind === "term" ? TERM_REST_MS : REST_MS;
  // Not motion: hover intent is judged by rest time; a reading hand drifts within REST_PX.
  rest = { node, x, y, timer: window.setTimeout(() => show(entry), wait) };
}

// A changing label can disappear without pointerout. Both events tell us where the pointer arrived.
function hoverBoundary(event: PointerEvent): void {
  if (!hovers(event)) return;
  const target = (event.type === "pointerover" ? event.target : event.relatedTarget) as Node | null;
  if (rest && !rest.node.contains(target)) cancelRest();
  if (clicked && !clicked.contains(target)) clicked = null;
  if (!open || open.pinned || open.keyboard) return;
  if (open.node.contains(target)) {
    clearTimeout(open.closing);
    open.closing = undefined;
  } else open.closing ??= window.setTimeout(dismiss, CLOSE_MS);
}

function pointerdown(event: PointerEvent): void {
  lastPointer = event.pointerType;
  const target = event.target as Node;
  if (open && !open.node.contains(target) && !open.bubble.contains(target)) hide();
  endPress();
  const entry = find(event.target);
  if (!entry) return;
  const { node, explains } = entry;
  const direct = asks(entry);
  if (hovers(event)) {
    cancelRest();
    clicked = node;
    const asked = explains && explainOnClick();
    if (asked && direct && open?.node === node) return hide();
    if (direct) return show(entry, asked);
    hide();
    if (!asked) return;
  }
  const current = { node, x: event.clientX, y: event.clientY, timer: 0, opened: false };
  press = current;
  if (!direct && open?.node !== node)
    // Not motion: a long press asks a control for its tip, with a mouse too once explanations wait to be asked.
    current.timer = window.setTimeout(() => {
      show(entry, true);
      current.opened = open?.node === node;
    }, LONG_PRESS_MS);
}

function pointermove(event: PointerEvent): void {
  if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > SLOP_PX) endPress();
  settle(event);
}

/** A tap on jargon or a fact toggles its tip; a tap on a control only runs it. */
function pointerup(event: PointerEvent): void {
  const current = press;
  if (!current) return;
  clearTimeout(current.timer);
  if (current.opened) return;
  press = null;
  if (event.pointerType !== "touch") return;
  const entry = entries.get(current.node);
  if (open?.node === current.node && open.pinned) hide();
  else if (entry && asks(entry)) show(entry, true);
}

/** A click that ends a long press which showed a tip, and any click on jargon, never acts on the control. */
function click(event: MouseEvent): void {
  const found = find(event.target);
  const longPressed = press?.opened && press.node === found?.node;
  if (longPressed) press = null;
  if (!found || (!longPressed && found.kind !== "term")) return;
  event.preventDefault();
  event.stopPropagation();
}

function contextmenu(event: Event): void {
  if (lastPointer === "touch" && find(event.target)) event.preventDefault();
}

/** Keyboard focus only (a key drops data-pointer), a microtask later, once a closing popover restored focus. */
function focusin(event: FocusEvent): void {
  const target = event.target as HTMLElement;
  queueMicrotask(() => {
    if (!target.matches(":focus-visible") || "pointer" in document.documentElement.dataset) return;
    const found = find(target) ?? findInside(target);
    if (found) show(found, false, true);
  });
}

/** A focused control explains through a term inside it. */
function findInside(host: HTMLElement): Entry | null {
  if (!host.matches(ACTIONABLE)) return null;
  for (const node of host.querySelectorAll<HTMLElement>("[data-tip], [data-clip]")) {
    const entry = entries.get(node);
    if (entry && (entry.text ?? clippedText(node))) return entry;
  }
  return null;
}

function focusout(event: FocusEvent): void {
  if (
    open &&
    (event.target as Node).contains(open.node) &&
    !open.node.contains(event.relatedTarget as Node | null)
  )
    hide();
}

const closeOnEscape = (event: KeyboardEvent) => {
  if (!open || event.key !== "Escape") return;
  // An open tip takes Escape, so it never reaches page shortcuts such as stopping a run.
  hide();
  event.preventDefault();
  event.stopPropagation();
};
const toggle = (event: Event) => {
  if (
    (event as ToggleEvent).newState === "closed" &&
    open &&
    (event.target as Node).contains(open.node)
  )
    hide();
};
const visibility = () => {
  if (document.visibilityState !== "visible") hide();
};
/** A pointer's tip closes as the page scrolls; a focused word keeps its tip beside it. */
const scroll = () => {
  if (open && !open.keyboard) hide();
  else if (open && !anchored()) place(open);
};

export function installTips(): void {
  const on = <K extends keyof DocumentEventMap>(
    type: K,
    listener: (event: DocumentEventMap[K]) => void,
  ) => document.addEventListener(type, listener, true);
  on("pointerover", hoverBoundary);
  on("pointerout", hoverBoundary);
  on("pointermove", pointermove);
  on("pointerdown", pointerdown);
  on("pointerup", pointerup);
  on("pointercancel", endPress);
  on("click", click);
  on("contextmenu", contextmenu);
  on("focusin", focusin);
  on("focusout", focusout);
  on("visibilitychange", visibility);
  on("toggle", toggle);
  on("keydown", closeOnEscape);
  on("scroll", scroll);
  window.addEventListener("blur", hide);
}

const clippedText = (node: HTMLElement) =>
  node.scrollWidth > node.clientWidth + 1 ? node.textContent.replace(/\s+/g, " ").trim() : "";

export function lazyClip(node: HTMLElement) {
  node.dataset.clip = "";
  attach({ node, kind: "clip", explains: false });
}

const clipped = new WeakMap<Element, () => void>();
let resized: ResizeObserver;

export function clip(): (node: HTMLElement) => void {
  return (node) => {
    const update = register(node, "clip");
    const measure = () => update(clippedText(node));
    const edited = new MutationObserver(measure);
    edited.observe(node, { childList: true, characterData: true, subtree: true });
    clipped.set(node, measure);
    resized ??= new ResizeObserver((records) => {
      for (const record of records) clipped.get(record.target)?.();
    });
    resized.observe(node);
    onCleanup(() => {
      edited.disconnect();
      clipped.delete(node);
      resized.unobserve(node);
    });
  };
}
