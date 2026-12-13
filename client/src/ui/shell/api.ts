// What the shell offers the views inside it: the route, the layout, and the moves that change what shows.
import type { Read, Signal } from "../../lib/signal";
import type { Live } from "../measure/live";
import type { Layout } from "./layout";
import type { Panel, Route } from "./navigation";

export interface Shell {
  readonly live: Live;
  readonly away: Read<boolean>;
  readonly route: Read<Route>;
  readonly layout: Layout;
  shown(panel: Panel): boolean;
  /** `invoker` takes focus back when the surface closes, if it can still take it. */
  toggle(panel: Panel, invoker?: HTMLElement | null): void;
  close(panel: Panel): void;
  /** The History workspace: the list, or one result in it; `null` from an open result steps back to the list. */
  history(id: string | null, invoker?: HTMLElement | null): void;
  /** Another result in the open one's place, on the same history entry. */
  swapResult(id: string): void;
  /** Back to the measurement; focus returns to whatever opened History. */
  closeHistory(): void;
  legal(invoker?: HTMLElement | null): void;
  /** Start over, asking first when that would stop a running test or drop an unsaved result. */
  startOver(): void;
  /** Start or stop a test, asking first before a new one replaces a result whose save failed. */
  toggleRun(): void;
  readonly customDuration: Signal<boolean>;
  readonly runWord: Read<string>;
}
