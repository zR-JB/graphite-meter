// The console, the page frame every view lives in; Settings, workspaces, status and Details in Tab order.
import "./shell.css";
import type { App } from "../../app/app";
import { markDocument } from "./document";
import { Show } from "../../lib/dom";
import { nextFrame } from "../../lib/frame";
import { reducedMotion } from "../../lib/motion";
import { insert } from "../../lib/jsx-runtime";
import { computed, effect, onCleanup, scope, type Read } from "../../lib/signal";
import { START_OVER } from "../../view/words";
import { LegalDialog } from "../legal/legal";
import { Announcements } from "../kit/announce";
import { ConfirmDialog } from "../kit/dialog";
import type { Shell } from "./api";
import { BINDINGS, RUN_CAP, STOP_CAP } from "./keys";
import { land } from "./land";
import { createLayout } from "./layout";
import type { Panel } from "./navigation";
import { markScrolled } from "./scrolled";
import { Sheet } from "./sheet";
import { createShell, SIDE, type Controller } from "./shell";
import { TopBar } from "./topbar";

export interface Views {
  measurement(shell: Shell): Node;
  settings(shell: Shell): Node;
  details(shell: Shell): Node;
  /** Built as History opens and disposed as it closes. */
  history(shell: Shell, selectedId: Read<string | null>): Node;
  /** The status strip's facts, before the keyboard hints. */
  status(shell: Shell): Node;
  toast(shell: Shell): Node;
  connectivity(shell: Shell): Node;
}

// Mounting changes nothing, so its own CSS motion ends at once; a sheet the link opens, and the moves it makes, play.
const settle = (frame: HTMLElement) => {
  for (const animation of frame.getAnimations({ subtree: true }))
    if (
      (animation instanceof CSSAnimation || animation instanceof CSSTransition) &&
      animation.timeline === document.timeline &&
      Number.isFinite(animation.effect!.getComputedTiming().endTime) &&
      !(animation.effect as KeyframeEffect).target!.closest(".sheet-layer")
    )
      animation.finish();
};

/** Beside a sheet, on its --dur-sheet and curve. */
const SLIDE = { duration: 220, easing: "cubic-bezier(0.215, 0.743, 0.41, 0.945)" };

/** Mounts the console into `root` and renders the URL it loaded with; the disposer takes it down again. */
export function mountConsole(
  root: HTMLElement,
  app: App,
  views: Views,
): { shell: Shell; dispose(): void } {
  const [shell, dispose] = scope(() => {
    markDocument(app.preferences);
    const frame = (
      <main
        id="console"
        data-phase={app.run.phase}
        data-readiness={() => (app.blocker() ? "blocked" : app.servers.selectionState())}
      />
    ) as HTMLElement;
    // In the page first, so the layout starts from the console's real width.
    root.append(frame);
    onCleanup(() => frame.remove());
    const layout = createLayout(frame);
    const ctl = createShell(app, layout);
    const { shell } = ctl;

    const stageStyle = computed(() => {
      const { left, right } = ctl.docks();
      return `margin-inline: ${left.column}px ${right.column}px`;
    });
    // A stage takes its final place at once and slides there from the old one; a dragged edge tracks the pointer.
    let panels = ctl.panels.peek();
    let centre = 0;
    let offset = 0;
    let slides: Animation[] = [];
    effect(() => {
      const { left, right } = ctl.docks();
      const [from, before] = [centre, panels];
      centre = (left.column - right.column) / 2;
      panels = ctl.panels();
      if (panels === before || centre === from || reducedMotion.peek() || document.hidden) return;
      offset =
        from - centre + offset * (1 - (slides[0]?.effect!.getComputedTiming().progress ?? 1));
      for (const running of slides) running.cancel();
      const started = [...frame.querySelectorAll(":scope > .stage")].map((stage) =>
        stage.animate({ translate: [`${offset}px`, "0px"] }, SLIDE),
      );
      slides = started;
      // A kept animation would keep the stage of a view the user has left.
      started[0]!.onfinish = () => {
        if (slides === started) slides = [];
      };
    });

    const toast = views.toast(shell) as HTMLElement;
    effect(() => toast.style.setProperty("--docked", `${ctl.docks().right.column}px`));

    const { away } = shell;
    const previous = computed(
      () => app.run.preparation() === "failed" && app.run.phase() !== "idle",
    );
    const measurement = (
      <section
        class={() =>
          `stage measurement-stage${away() ? " away" : ""}${previous() ? " previous" : ""}`
        }
        style={stageStyle}
        aria-label="Measurement workspace"
        tabindex="-1"
        aria-hidden={() => (away() ? "true" : undefined)}
        inert={() => ctl.flyout() || away()}
      >
        {views.measurement(shell)}
      </section>
    ) as HTMLElement;
    ctl.elements.measurement = measurement;
    effect(() => {
      if (away()) land(measurement);
    });

    const asking = computed(() => START_OVER[ctl.reset.reason()]);
    insert(frame, [
      <TopBar app={app} shell={shell} ctl={ctl} connectivity={views.connectivity(shell)} />,
      sheet(app, ctl, "settings", "Settings", () => views.settings(shell)),
      <Show when={ctl.historyOpen}>
        {() => (
          <section
            class="stage history-stage"
            style={stageStyle}
            inert={ctl.flyout}
            ref={(node) => {
              ctl.elements.history = node;
              onCleanup(() => {
                if (ctl.elements.history === node) ctl.elements.history = null;
              });
            }}
          >
            {views.history(shell, ctl.selectedId)}
          </section>
        )}
      </Show>,
      <Show when={() => ctl.workspace() === "not-found"}>
        {() => (
          <section class="stage history-stage" style={stageStyle} inert={ctl.flyout}>
            <div class="empty-state">
              <h1>Page not found</h1>
              <a class="btn btn-accent" href="#/">
                Return to measurement
              </a>
            </div>
          </section>
        )}
      </Show>,
      measurement,
      <footer class="status" inert={ctl.flyout}>
        {views.status(shell)}
        <ShortcutHints app={app} shell={shell} />
      </footer>,
      sheet(app, ctl, "details", "Details", () => views.details(shell)),
      toast,
      <Announcements />,
      <ConfirmDialog
        open={ctl.reset.open}
        id="reset-confirm"
        title={() => asking().title}
        description={() => asking().description}
        cancel={() => asking().cancel}
        confirm={() => asking().confirm}
        save={
          <Show when={() => ctl.reset.reason() === "offer"}>
            {() => (
              <button type="button" class="btn btn-primary" onclick={ctl.saveAndStartOver}>
                Save and start over
              </button>
            )}
          </Show>
        }
        onCancel={() => ctl.reset.open.set(false)}
        onConfirm={ctl.confirmStartOver}
      />,
      <LegalDialog open={ctl.legalOpen} invoker={ctl.legalInvoker} onClose={ctl.closeLegal} />,
    ]);

    settle(frame);
    nextFrame(() => settle(frame));
    ctl.start();
    onCleanup(markScrolled());
    return shell;
  });
  return { shell, dispose };
}

function sheet(app: App, ctl: Controller, panel: Panel, title: string, build: () => Node): Node {
  const side = SIDE[panel];
  return (
    <Sheet
      side={side}
      title={title}
      open={computed(() => ctl.panels().includes(panel))}
      docked={ctl.docked}
      bottomSheet={ctl.shell.layout.bottomSheet}
      dock={computed(() => ctl.docks()[side])}
      preferred={computed(() => app.preferences.dockWidth()[side])}
      built={ctl.visited[panel]}
      onClose={() => ctl.shell.close(panel)}
      onResize={(px) => ctl.resize(side, px)}
      onReset={() => ctl.resetWidth(side)}
      ref={(node) => {
        ctl.elements.sheets[panel] = node;
      }}
    >
      {build}
    </Sheet>
  );
}

/** The keys the page answers, named in the strip while shortcuts are on; the run word's cell fits every run word. */
function ShortcutHints(props: { app: App; shell: Shell }): Node {
  const { app } = props;
  const current = props.shell.runWord;
  // Escape stops a run only with nothing open above the measurement.
  const stops = computed(() => {
    const route = props.shell.route();
    return (
      app.run.running() &&
      !app.run.preparing() &&
      route.kind === "app" &&
      route.workspace.kind === "measurement" &&
      !route.panels.length &&
      !route.legal
    );
  });
  return (
    <Show when={app.preferences.keyShortcuts}>
      {() => (
        <div class="command-hints" role="group" aria-label="Keyboard shortcuts">
          <span>
            <kbd>{RUN_CAP}</kbd>
            <span class="stop-hint" aria-hidden={() => (stops() ? undefined : "true")}>
              or <kbd>{STOP_CAP}</kbd>
            </span>
            {current}
          </span>
          {Object.values(BINDINGS)
            .filter((binding) => binding.hint)
            .map((binding) => (
              <Show when={() => binding.when({ saving: app.saving() })}>
                {() => (
                  <span>
                    <kbd>{binding.cap}</kbd>
                    {binding.label}
                  </span>
                )}
              </Show>
            ))}
        </div>
      )}
    </Show>
  );
}
