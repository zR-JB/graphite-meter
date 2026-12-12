export const FACET =
  "M12 .48 22 6.25l-3.4 1.96L12 4.4 5.4 8.21v7.58L12 19.6l6.6-3.81V13.6h-5.67l1.85-3.2H22v7.35l-10 5.77-10-5.77V6.25Z";
export const NEEDLE = "M6.87 15.83 11.76 7.36h3.47l-4.9 8.47Z";
const glyph = `<path class="facet" d="${FACET}"/><path fill="currentColor" d="${NEEDLE}"/>`;

export const BRAND_LINE = `<p class="brand"><svg class="mark" viewBox="0 0 24 24" aria-hidden="true">${glyph}</svg>Graphite Meter</p>`;

export function favicon(latency: string, text: string): string {
  const [facet, ink] = [schemes(latency), schemes(text)];
  const paint = (scheme: 0 | 1) => `svg{color:${ink[scheme]}}.facet{fill:${facet[scheme]}}`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>${paint(0)}` +
    `@media (prefers-color-scheme:dark){${paint(1)}}</style>${glyph}</svg>`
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
