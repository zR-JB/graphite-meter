// Rows that unfold as they arrive and fold before they leave; out of sight they land at once.
import { clear, insert, type Child } from "../../lib/jsx-runtime";
import { visible } from "../kit/focus";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, scope, signal, untrack, type Read } from "../../lib/signal";

const UNFOLD_MS = 180;

export function disclosure(
  search: Read<readonly string[]> | undefined,
  labels: () => string,
  open = signal(false),
) {
  const dismissed = signal<readonly string[] | undefined>(undefined);
  const expanded = computed(() => {
    if (open()) return true;
    const terms = search?.();
    if (!terms?.length || terms === dismissed()) return false;
    const text = labels().toLowerCase();
    return terms.some((term) => term.length > 1 && text.includes(term));
  });
  const expand = (show: boolean) => {
    if (!show) dismissed.set(search?.peek());
    open.set(show);
  };
  return { expanded, expand };
}

/** A row from nothing to its own height, padding and edge; it shows by halfway. */
function frames(row: HTMLElement): Keyframe[] {
  const style = getComputedStyle(row);
  const folded = {
    height: "0px",
    minHeight: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
    borderTopWidth: "0px",
  };
  return [
    { ...folded, opacity: 0, overflow: "hidden" },
    { opacity: 1, offset: 0.5 },
    {
      height: style.height,
      minHeight: style.minHeight,
      paddingTop: style.paddingTop,
      paddingBottom: style.paddingBottom,
      borderTopWidth: style.borderTopWidth,
      opacity: 1,
      overflow: "hidden",
    },
  ];
}

export function Unfold(props: { when: () => boolean; children: () => Child }): Node {
  const fragment = document.createDocumentFragment();
  const start = fragment.appendChild(document.createComment(""));
  const end = fragment.appendChild(document.createComment(""));
  let content: { dispose: () => void; motion: Animation[] } | null = null;
  let open = false;
  let mounted = false;

  const rows = () => {
    const found: HTMLElement[] = [];
    for (let node = start.nextSibling; node && node !== end; node = node.nextSibling)
      if (node instanceof HTMLElement) found.push(node);
    return found;
  };
  const remove = () => {
    content?.dispose();
    content = null;
    clear(start, end);
  };
  // A canceled animation lingers with the timeline until its next frame; without its effect it holds no row.
  const stop = () => {
    for (const animation of content?.motion ?? []) {
      animation.onfinish = null;
      animation.cancel();
      animation.effect = null;
    }
    if (content) content.motion = [];
  };
  // The motion ends as one; what is wanted by then stays.
  const settle = () => {
    stop();
    if (!open) remove();
  };
  const play = (items: HTMLElement[]) => {
    const easing = open
      ? getComputedStyle(start.parentElement!).getPropertyValue("--ease-out").trim() || "ease-out"
      : "ease-in";
    const direction = open ? "normal" : "reverse";
    const keyframes = items.map(frames);
    content!.motion = items.map((row, i) =>
      row.animate(keyframes[i]!, { duration: UNFOLD_MS, easing, fill: "both", direction }),
    );
    if (content!.motion[0]) content!.motion[0].onfinish = settle;
    else settle();
  };

  const wanted = computed(() => !!props.when());
  effect(() => {
    open = wanted();
    const moving = !reducedMotion() && mounted && !document.hidden && visible(start.parentElement);
    mounted = true;
    untrack(() => {
      if (!content) {
        if (!open) return;
        const built = document.createDocumentFragment();
        const [, dispose] = scope(() => insert(built, props.children()));
        content = { dispose, motion: [] };
        end.before(built);
      } else if (open && !content.motion.length) return;
      const items = rows();
      for (const row of items) row.inert = !open;
      if (!moving) return settle();
      const first = content.motion[0];
      if (!first) return play(items);
      if (first.effect?.getComputedTiming().progress === Number(open)) return settle();
      for (const animation of content.motion) animation.reverse();
    });
  });
  onCleanup(() => {
    stop();
    remove();
  });
  return fragment;
}
