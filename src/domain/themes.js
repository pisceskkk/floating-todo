/* Built-in theme presets (pure data, no DOM or platform deps).
 * `id` is the stable contract: it is stored in settings.themeId, mirrored to
 * html[data-theme-pack], and is what future exported/imported theme files refer to. */

/** @type {ThemePreset[]} */
export const THEMES = [
  {
    id: 'default',
    name: '液态玻璃',
    appearance: null,
    surface: null,
    customBg: true,
    opacity: null,
  },
  {
    id: 'cyberpunk-hologram',
    name: '赛博全息',
    appearance: 'dark',
    surface: 'flat',
    customBg: false,
    opacity: 0.3,
  },
];

export const DEFAULT_THEME_ID = THEMES[0].id;

/** Resolves a stored theme id; unknown or missing ids fall back to the default theme. */
export function resolveTheme(id) {
  return THEMES.find((theme) => theme.id === id) || THEMES[0];
}
