import "./account.css";
import type { App } from "../../app/app";
import { csrfHeaders, type Account } from "../../engine/net/page";
import { AUTH_ROUTES } from "../../protocol/routes";
import { Show } from "../../lib/dom";
import { computed, onCleanup, signal } from "../../lib/signal";
import { ConfirmDialog } from "../kit/dialog";
import { Icon } from "../kit/icon";
import { tip } from "../kit/tip";

export function AccountControl({ app }: { app: App }): Node {
  const account = signal<Account | null>(null);
  const request = new AbortController();
  let reading = false;
  const read = async () => {
    if (reading || document.hidden) return;
    reading = true;
    const value = await app.session.account(request.signal);
    reading = false;
    if (!value || request.signal.aborted) return;
    request.abort();
    account.set(value);
  };
  document.addEventListener("visibilitychange", read, request);
  window.addEventListener("online", read, request);
  onCleanup(() => request.abort());
  void read();

  return (
    <Show when={account}>
      {(session) => {
        const { provider, name, csrf } = session.peek();
        const label = provider === "local" ? "Local operator" : name;
        const identity = provider === "local" ? "Operator session" : provider;
        const confirming = signal<"everywhere" | "unsaved" | null>(null);
        const unsaved = () => confirming() === "unsaved";
        let form: HTMLFormElement;
        let token: HTMLInputElement;
        let scope: HTMLInputElement;
        let everywhere: HTMLButtonElement;
        const leave = () => {
          token.value = csrfHeaders("POST", document.cookie)["X-CSRF-Token"] ?? csrf;
          app.dispose();
          form.submit();
        };
        const signOut = async (all: boolean) => {
          if (app.signingOut.peek()) return;
          scope.disabled = !all;
          await app.signOut();
          if (app.saver.pending.peek() || (app.run.result.peek() && app.saver.unsaved.peek()))
            confirming.set("unsaved");
          else leave();
        };
        return [
          <form
            class="account"
            method="post"
            action={AUTH_ROUTES.logout}
            aria-label={`${label}, ${identity}`}
            ref={(node) => (form = node)}
            onsubmit={(event) => {
              event.preventDefault();
              void signOut(false);
            }}
          >
            <input type="hidden" name="csrf" value={csrf} ref={(node) => (token = node)} />
            <input type="hidden" name="scope" value="all" disabled ref={(node) => (scope = node)} />
            <div class="identity" ref={tip(`${label}\n${identity}`)}>
              <span class="avatar" aria-hidden="true">
                <Icon name="person" />
              </span>
              <strong class="name">{label}</strong>
            </div>
            <button
              class="btn btn-icon key signout everywhere"
              type="button"
              aria-label={`Sign out ${label} everywhere`}
              ref={(node) => {
                everywhere = node;
                tip("End all sessions for this account")(node);
              }}
              onclick={() => {
                if (!app.signingOut.peek()) confirming.set("everywhere");
              }}
            >
              <Icon name="power" />
            </button>
            <button
              class="btn btn-icon key signout"
              type="submit"
              aria-label={`Sign out ${label}`}
              ref={tip("Sign out")}
            >
              <Icon name="exit" />
            </button>
          </form>,
          <ConfirmDialog
            open={computed(() => !!confirming())}
            id="sign-out"
            invoker={() => (unsaved() ? null : everywhere)}
            title={() => (unsaved() ? "Sign out without saving?" : "Sign out everywhere?")}
            description={() =>
              unsaved()
                ? "Signing out now discards results that haven’t been saved in History."
                : `End every session of ${label} on all devices, including this one.`
            }
            cancel="Stay signed in"
            confirm={() => (unsaved() ? "Sign out" : "Sign out everywhere")}
            onCancel={() => {
              if (unsaved()) app.stay();
              confirming.set(null);
            }}
            onConfirm={() => {
              const leaveNow = unsaved();
              confirming.set(null);
              if (leaveNow) leave();
              else void signOut(true);
            }}
          />,
        ];
      }}
    </Show>
  );
}
