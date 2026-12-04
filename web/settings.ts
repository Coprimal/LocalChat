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
