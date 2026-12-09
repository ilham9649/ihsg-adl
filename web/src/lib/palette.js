// Colours for the charts and SVG figures, read from the design tokens in
// global.css, so a figure can't drift from the page around it. A canvas can't
// take a CSS variable, so they are resolved once, here. The fallbacks are the
// same values, for a script that runs before the stylesheet applies.

const css = typeof document === 'undefined' ? null : getComputedStyle(document.documentElement);
const token = (name, fallback) => css?.getPropertyValue(name).trim() || fallback;

export const UP = token('--up', '#2f6b4f');
export const DOWN = token('--down', '#b0392c');
export const INK = token('--ink', '#1a1714');
export const INK_SOFT = token('--ink-soft', '#4a443c');
export const INK_FAINT = token('--ink-faint', '#6f685c');
export const SLATE = token('--slate', '#3f5170');
// --gold is the text gold (AA on paper); lines and marks use the brighter one.
export const GOLD = token('--gold-line', '#a67a26');
export const SURFACE = token('--surface', '#fbf8f2');
export const RULE = token('--rule', '#ddd4c3');

/** A #rrggbb colour at an opacity: alpha('#2f6b4f', .12) → 'rgba(47,107,79,0.12)'. */
export function alpha(hex, a) {
  const n = parseInt(hex.replace('#', ''), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// Washes for shaded bands: a zone that means "up", "down", or only "notable".
export const UP_WASH = alpha(UP, 0.1);
export const DOWN_WASH = alpha(DOWN, 0.08);
export const INK_WASH = alpha(INK, 0.055);
