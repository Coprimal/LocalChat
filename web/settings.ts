import { useSyncExternalStore } from 'react';

/** Message actions that can sit in the hover toolbar; the others go to its "..." menu. */
export const QUICK_ACTIONS = [
  { id: 'react', label: 'React' },
  { id: 'reply', label: 'Reply' },
  { id: 'copy', label: 'Copy' },
  { id: 'pin', label: 'Pin' },
  { id: 'wrap', label: 'Wrap lines (code blocks)' },
] as const;

export type QuickAction = (typeof QUICK_ACTIONS)[number]['id'];

const KEY = 'localchat:quick-actions';
const DEFAULT: QuickAction[] = ['copy', 'wrap'];
const listeners = new Set<() => void>();

function read(): QuickAction[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw == null) return DEFAULT;
    const ids = JSON.parse(raw);
    return Array.isArray(ids) ? QUICK_ACTIONS.map((a) => a.id).filter((id) => ids.includes(id)) : DEFAULT;
  } catch {
    return DEFAULT;
  }
}

let current = read();

export function setQuickActions(ids: QuickAction[]) {
  current = QUICK_ACTIONS.map((a) => a.id).filter((id) => ids.includes(id));
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage disabled (private mode): the choice lasts until the page reloads.
  }
  listeners.forEach((l) => l());
}

export function useQuickActions(): QuickAction[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

/** Colour theme of this browser: "system" follows the OS; the others set data-mode on <html> (index.html applies it before the first paint). */
export const THEMES = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
] as const;

export type Theme = (typeof THEMES)[number]['id'];

const THEME_KEY = 'localchat:theme';
const themeListeners = new Set<() => void>();

function readTheme(): Theme {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    return raw === 'light' || raw === 'dark' ? raw : 'system';
  } catch {
    return 'system';
  }
}

let theme = readTheme();

export function setTheme(next: Theme) {
  theme = next;
  if (next === 'system') delete document.documentElement.dataset.mode;
  else document.documentElement.dataset.mode = next;
  try {
    if (next === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, next);
  } catch {
    // Storage disabled (private mode): the choice lasts until the page reloads.
  }
  themeListeners.forEach((l) => l());
}

export function useTheme(): Theme {
  return useSyncExternalStore(
    (l) => {
      themeListeners.add(l);
      return () => themeListeners.delete(l);
    },
    () => theme,
  );
}
