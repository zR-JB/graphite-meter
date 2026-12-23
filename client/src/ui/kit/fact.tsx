/** One row of a `kv` list; `explain` is the label's tip. */
export const fact = (
  label: string,
  value: string | (() => string),
  explain?: (node: HTMLElement) => void,
  aside?: string | (() => string),
): Node => (
  <div>
    <dt ref={explain}>{label}</dt>
    <dd>
      {value}
      {aside && <span class="aside">{aside}</span>}
    </dd>
  </div>
);
