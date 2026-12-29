// The command palette (issue #439, DESIGN.md 5.2): which entries match what the user typed, in which order, and the
// key that opens it. No browser or React imports, so it is unit tested.

// parties, documents and entries hold what the org's search found (#673); notes what the notes search found (#1675);
// comms holds matching project discussion messages (#8340); messengerChannels and messengerMessages hold matching
// Ludy Messenger channels and accessible message hits (#13395); conversations holds matching CRM Inbox customer
// conversations (#13449); employees holds salary-safe directory hits (#9515);
// recent holds per-org MRU screens/records shown when empty (#4525).
export type PaletteGroup =
  | 'recent'
  | 'go'
  | 'proposals'
  | 'parties'
  | 'documents'
  | 'entries'
  | 'deals'
  | 'contacts'
  | 'projects'
  | 'tasks'
  | 'signEnvelopes'
  | 'calendarEvents'
  | 'notes'
  | 'comms'
  | 'messengerChannels'
  | 'messengerMessages'
  | 'conversations'
  | 'employees'
  | 'orgs'
  | 'actions';

export const PALETTE_GROUPS: readonly PaletteGroup[] = [
  'recent',
  'go',
  'proposals',
  'parties',
  'documents',
  'entries',
  'deals',
  'contacts',
  'projects',
  'tasks',
  'signEnvelopes',
  'calendarEvents',
  'notes',
  'comms',
  'messengerChannels',
  'messengerMessages',
  'conversations',
  'employees',
  'orgs',
  'actions',
];

export const MAX_PALETTE_RECENTS = 5;
export const MAX_PALETTE_EXPANDED_RESULTS = 5;
export const MAX_PALETTE_EMPLOYEES = 8;
export const MAX_PALETTE_CONVERSATIONS = 8;

export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  // A second line (a proposal's title and amount); matched like the label.
  detail?: string;
  // Extra words that find the entry without being shown.
  keywords?: string;
}

export interface PaletteEntry extends PaletteItem {
  run: () => void;
  badge?: string;
  children?: readonly PaletteEntry[];
}

// Folds case and Vietnamese marks, so "so sach" finds "Sổ sách" and "dien" finds "Điện". Đ has no decomposition in
// Unicode, so it is mapped by hand.
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();
}

// The entries whose label, detail or keywords contain every typed word, grouped in PALETTE_GROUPS order. Inside a
// group a label that starts with the query comes first, then one that contains it, then the rest in their original
// order; each group shows at most `perGroup` entries (`recent` only shows on an empty query and caps at 5).
export function filterPalette<T extends PaletteItem>(items: readonly T[], query: string, perGroup = 8): T[] {
  const q = fold(query.trim());
  const words = q.split(/\s+/).filter(Boolean);
  const matches = items.flatMap((item, index) => {
    if (item.group === 'recent' && words.length > 0) return [];
    const haystack = fold(`${item.label} ${item.detail ?? ''} ${item.keywords ?? ''}`);
    if (!words.every((w) => haystack.includes(w))) return [];
    const label = fold(item.label);
    const score = !q || label.startsWith(q) ? 0 : label.includes(q) ? 1 : 2;
    return [{ item, index, score }];
  });
  matches.sort(
    (a, b) => PALETTE_GROUPS.indexOf(a.item.group) - PALETTE_GROUPS.indexOf(b.item.group) || a.score - b.score || a.index - b.index,
  );
  const shown = new Map<PaletteGroup, number>();
  return matches.flatMap(({ item }) => {
    const n = shown.get(item.group) ?? 0;
    const limit = item.group === 'recent' ? Math.min(perGroup, MAX_PALETTE_RECENTS) : perGroup;
    if (n >= limit) return [];
    shown.set(item.group, n + 1);
    return [item];
  });
}

// Finds an active inline submenu entry by id when it has child options.
export function findSubmenuEntry<T extends PaletteItem & { children?: readonly T[] | undefined }>(
  entries: readonly T[],
  submenuId: string | null,
): T | null {
  if (!submenuId) return null;
  const entry = entries.find((item) => item.id === submenuId);
  return entry && entry.children && entry.children.length > 0 ? entry : null;
}

// Resolves visible palette results at root or inside an inline submenu (without capping submenu children at 8).
export function resolvePaletteResults<T extends PaletteItem & { children?: readonly T[] | undefined }>(
  entries: readonly T[],
  query: string,
  found: readonly T[],
  submenu: T | null,
): T[] {
  if (submenu) {
    const children = submenu.children ?? [];
    return filterPalette(children, query, Math.max(children.length, 1));
  }
  return withFound(filterPalette(entries, query), found);
}

// What the server's search (#673) is asked for, or null: two characters at least, and a letter or a digit among them
// (the server answers nothing for "!!" anyway).
export function searchTerm(query: string): string | null {
  const q = query.trim();
  return q.length >= 2 && /[\p{L}\p{N}]/u.test(q) ? q.slice(0, 100) : null;
}

// The palette's list: what filterPalette kept, then what the server's search found, in PALETTE_GROUPS order so the
// arrow keys walk the list as it is shown. Found entries are not filtered again: the server matched them, by words
// a label may not show (a typed amount, a tax code).
export function withFound<T extends PaletteItem>(local: readonly T[], found: readonly T[]): T[] {
  return [...local, ...found]
    .map((item, index) => ({ item, index }))
    .sort((a, b) => PALETTE_GROUPS.indexOf(a.item.group) - PALETTE_GROUPS.indexOf(b.item.group) || a.index - b.index)
    .map(({ item }) => item);
}

interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
}

// Ctrl K, or Cmd K on a Mac, toggles the palette from anywhere, even while typing in a field.
export function isPaletteShortcut(event: KeyLike): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.repeat && event.key.toLowerCase() === 'k';
}

// The step the arrow keys take through `count` results from `active`, wrapping at both ends; null for any other key.
// Home and End stay with the text field (the editable combobox pattern), so they move the caret.
export function moveActive(key: string, active: number, count: number): number | null {
  if (count === 0) return null;
  if (key === 'ArrowDown') return (active + 1) % count;
  if (key === 'ArrowUp') return (active - 1 + count) % count;
  return null;
}
