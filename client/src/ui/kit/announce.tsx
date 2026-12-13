import { effect } from "../../lib/signal";
import { activeModal } from "./focus";

const KEPT = 3;

export function announce(text: string): void {
  if (!text) return;
  const region =
    activeModal()?.querySelector(".announcements") ?? document.getElementById("announcements");
  if (!region) return;
  region.append(<p>{text}</p>);
  if (region.childElementCount > KEPT) region.firstElementChild!.remove();
}

/** What it says at first is already on screen. */
export function announceChanges(text: () => string): void {
  let previous: string | undefined;
  effect(() => {
    const current = text();
    if (previous !== undefined && current !== previous) announce(current);
    previous = current;
  });
}

export const Announcements = ({ modal }: { modal?: boolean }) => (
  <div class="sr-only announcements" id={modal ? undefined : "announcements"} aria-live="polite" />
);
