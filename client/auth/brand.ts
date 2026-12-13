export const HEX_G =
  "M12.35.66 21.4 5.88a.4.4 0 0 1 0 .69l-2.75 1.59q-.2.12-.4 0l-6-3.47q-.25-.14-.5 0" +
  "L5.8 8.13q-.25.14-.25.43v6.88q0 .29.25.43l5.95 3.44q.25.14.5 0l5.95-3.44q.25-.14.25-.43" +
  "v-1.07a.49.49 0 0 0-.49-.49h-3.72a.4.4 0 0 1-.34-.6l1.53-2.65q.11-.2.34-.2h5.53" +
  "a.7.7 0 0 1 .7.7v6.24q0 .41-.35.61l-9.3 5.36q-.35.2-.7 0l-9.3-5.36Q2 17.78 2 17.37" +
  "V6.63q0-.41.35-.61l9.3-5.36q.35-.2.7 0Z";
export const SLASH =
  "M7.54 15.03a.45.45 0 0 1-.16-.62l4.02-6.96q.13-.23.39-.23h1.51q.12 0 .23.06l1.09.63" +
  "a.45.45 0 0 1 .16.62l-4.02 6.96q-.13.23-.39.23H8.86q-.12 0-.23-.06Z";
const glyph = `<path fill="currentColor" d="${HEX_G}"/><path d="${SLASH}"/>`;

export const BRAND_LINE = `<p class="brand"><svg class="brand-glyph" viewBox="0 0 24 24" aria-hidden="true">${glyph}</svg>Graphite Meter</p>`;

export function favicon(text: string, upload: string): string {
  const [ink, accent] = [schemes(text), schemes(upload)];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" color="${ink[0]}" fill="${accent[0]}">` +
    `<style>@media (prefers-color-scheme:dark){svg{color:${ink[1]};fill:${accent[1]}}}</style>${glyph}</svg>`
  );
}

/** `light-dark(oklch(…), oklch(…))` as its two sRGB hex colors, clipped to the gamut. */
function schemes(token: string): [string, string] {
  const pair = [...token.matchAll(/oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/g)].map((lch) =>
    hex(Number(lch[1]), Number(lch[2]), Number(lch[3])),
  );
  if (!token.startsWith("light-dark(") || pair.length !== 2)
    throw new Error(`not a light-dark() oklch pair: ${token}`);
  return pair as [string, string];
}

// OKLab to linear sRGB as in CSS Color 4.
function hex(lightness: number, chroma: number, hue: number): string {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const encode = (value: number) => {
    const clipped = Math.min(1, Math.max(0, value));
    const gamma = clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * clipped ** (1 / 2.4) - 0.055;
    return Math.round(gamma * 255);
  };
  return `#${Uint8Array.from(linear, encode).toHex()}`;
}
