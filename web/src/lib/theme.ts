// Light and dark themes: the choice is stored in localStorage, the default follows the system.
// The choice sets `data-theme` on <html> (tokens.css turns it into `color-scheme`, so every `light-dark()` token
// follows); "system" removes it and the browser's preference decides. Screens not yet rebuilt on the tokens still use
// Tailwind's `dark:` variant, so the `.dark` class is kept in step with the resolved theme.
export type ThemeChoice = 'light' | 'dark' | 'system';
const KEY = 'brain.theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

export function loadTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

/** The theme actually shown for a choice: "system" asks the browser. */
export function resolveTheme(choice: ThemeChoice): 'light' | 'dark' {
  if (choice !== 'system') return choice;
  return window.matchMedia?.(DARK_QUERY).matches === true ? 'dark' : 'light';
}

let unwatch: (() => void) | null = null;

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
  root.classList.toggle('dark', resolveTheme(choice) === 'dark');
  // While the choice is "system", follow the system when it changes (the legacy `.dark` class too).
  unwatch?.();
  unwatch = null;
  const mq = choice === 'system' ? window.matchMedia?.(DARK_QUERY) : undefined;
  if (mq?.addEventListener) {
    const onChange = () => root.classList.toggle('dark', mq.matches);
    mq.addEventListener('change', onChange);
    unwatch = () => mq.removeEventListener('change', onChange);
  }
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    if (choice === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // private mode: the theme simply isn't remembered
  }
  applyTheme(choice);
}

export function nextTheme(choice: ThemeChoice): ThemeChoice {
  return choice === 'system' ? 'light' : choice === 'light' ? 'dark' : 'system';
}
