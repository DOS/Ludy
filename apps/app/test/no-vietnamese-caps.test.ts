// SPDX-License-Identifier: AGPL-3.0-only
// No all-caps on a Vietnamese phrase longer than two words (DESIGN.md 3.2, #4517, #6147): stacked diacritics in capitals at 12 px are
// hard to read on a phone. The guard reads the source of routes/ and components/, finds each element whose class holds a bare
// `uppercase` (not `first-letter:uppercase`), resolves the catalog keys its text comes from (`t('key')` against the namespace of the
// `useTranslations('ns')` above it) in vi.ts, and fails when one holds more than two words. A plain grep is not enough: a one-word
// label or a code may stay in capitals, and only the catalog says which a key is. A label that must stay in capitals is in
// ALLOWED with the reason; an entry whose element is gone or no longer long must leave the list.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { vi } from '../src/i18n/messages/vi';

const src = join(import.meta.dirname, '..', 'src');
const BARE_UPPERCASE = /(?<![\w:-])uppercase(?![\w-])/g;

// The elements kept in capitals on purpose, as `<file under src>::<catalog key>`, each with its reason.
const ALLOWED: Readonly<Record<string, string>> = {};

type Catalog = Readonly<Record<string, unknown>>;

type Hit = { file: string; key: string; words: number; text: string };

// The catalog node at a path (`a.b.c`; the empty path is the catalog), or undefined.
function nodeAt(catalog: Catalog, path: string): unknown {
  let node: unknown = catalog;
  for (const part of path === '' ? [] : path.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Catalog)[part];
  }
  return node;
}

// The message at a path, or undefined when it is missing or not a message.
function lookup(catalog: Catalog, path: string): string | undefined {
  const node = nodeAt(catalog, path);
  return typeof node === 'string' ? node : undefined;
}

// The entries of a namespace: its own messages, and the names of its groups.
function entries(catalog: Catalog, namespace: string): { messages: [string, string][]; groups: string[] } {
  const node = nodeAt(catalog, namespace);
  const all = typeof node === 'object' && node !== null ? Object.entries(node as Catalog) : [];
  return {
    messages: all.filter((e): e is [string, string] => typeof e[1] === 'string'),
    groups: all.filter((e) => typeof e[1] === 'object' && e[1] !== null).map((e) => e[0]),
  };
}

// The words of a message, as a reader counts them: ICU arguments are not words, and a token with no letter is not one.
function wordCount(message: string): number {
  let text = message;
  for (let previous = ''; previous !== text; ) {
    previous = text;
    text = text.replace(/\{[^{}]*\}/g, ' ');
  }
  return text.split(/\s+/).filter((token) => /\p{L}/u.test(token)).length;
}

// The index just past the `>` that ends the opening tag starting at `from`: a `>` inside braces or quotes does not end it.
function openingEnd(text: string, from: number): number {
  let depth = 0;
  let quote = '';
  for (let i = from; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || (c === "'" && depth === 0)) quote = c;
    else if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    else if (c === '>' && depth === 0) return i + 1;
  }
  return -1;
}

// Every catalog key with more than two Vietnamese words in an element of `source` that is set in capitals.
function capsHits(file: string, source: string, catalog: Catalog): Hit[] {
  const declared = [...source.matchAll(/\bconst\s+(\w+)\s*=\s*useTranslations\(\s*(?:'([^']*)')?\s*\)/g)].map((m) => ({
    name: m[1] as string,
    namespace: m[2] ?? '',
    at: m.index,
  }));
  const hits: Hit[] = [];
  for (const match of source.matchAll(BARE_UPPERCASE)) {
    const open = source.lastIndexOf('<', match.index);
    const tag = open < 0 ? null : /^<([\w.]+)/.exec(source.slice(open, open + 60));
    if (!tag) continue;
    const end = openingEnd(source, open + tag[0].length);
    // A class that is not on an element's own opening tag (a constant, a helper) is not read here; a self-closing element has no text.
    if (end < 0 || match.index >= end || source.charAt(end - 2) === '/') continue;
    const close = source.indexOf(`</${tag[1]}>`, end);
    const children = source.slice(end, close < 0 ? source.length : close);
    for (const call of children.matchAll(/\b(\w+)\(\s*(?:(['"`])([\w.]+)\2)?/g)) {
      const fn = call[1] as string;
      const key = call[3];
      const own = declared.filter((d) => d.name === fn && d.at < match.index).at(-1);
      // A key that is computed (`tStatus(item.status)`) on a translator the file declared: any message of its namespace could show.
      if (key === undefined) {
        if (!own) continue;
        for (const [name, value] of entries(catalog, own.namespace).messages) {
          if (wordCount(value) > 2) hits.push({ file, key: `${own.namespace}.${name}`, words: wordCount(value), text: value });
        }
        continue;
      }
      // A translator the file did not declare with useTranslations (a wrapper, a prop): try the namespaces the file does declare, and
      // the groups one level below each (`notes.import.<key>` for a wrapper that adds `import.`).
      const prefix = (namespace: string) => (namespace ? `${namespace}.` : '');
      const paths = own
        ? [`${prefix(own.namespace)}${key}`]
        : declared.flatMap((d) => [`${prefix(d.namespace)}${key}`, ...entries(catalog, d.namespace).groups.map((g) => `${prefix(d.namespace)}${g}.${key}`)]);
      let text = '';
      let path = key;
      for (const p of paths) {
        const found = lookup(catalog, p);
        if (found !== undefined && wordCount(found) > wordCount(text)) {
          text = found;
          path = p;
        }
      }
      const words = wordCount(text);
      if (words > 2) hits.push({ file, key: path, words, text });
    }
  }
  return hits;
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.tsx') ? [path] : [];
  });
}

const files = ['routes', 'components'].flatMap((dir) => sources(join(src, dir)));
const hits = files.flatMap((path) => {
  const file = relative(src, path).split(sep).join('/');
  return capsHits(file, readFileSync(path, 'utf8'), vi);
});

describe('Vietnamese labels are not set in capitals', () => {
  it('reads the routes and components', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('has no element of more than two Vietnamese words in capitals but the allowed ones', () => {
    const found = hits.filter((h) => ALLOWED[`${h.file}::${h.key}`] === undefined);
    expect(
      found.map((h) => `${h.file}: "${h.text}" (${h.key}, ${h.words} words) is set in capitals; drop \`uppercase\` (and \`tracking-wide\`) or allow it with a reason`),
    ).toEqual([]);
  });

  it('keeps no allowed entry that is gone, short, or without a reason', () => {
    const live = new Set(hits.map((h) => `${h.file}::${h.key}`));
    expect(Object.keys(ALLOWED).filter((entry) => !live.has(entry))).toEqual([]);
    expect(Object.entries(ALLOWED).filter(([, reason]) => reason.trim().length < 20)).toEqual([]);
  });

  it('fails on a fixture that sets a long label in capitals again', () => {
    const catalog = {
      shop: { orders: 'Đơn hàng đang chờ', code: 'Mã', pair: 'Cuộc họp', args: 'Tổng {count} {unit}', import: { preview: 'Xem trước khi nhập' } },
      state: { open: 'Đang mở', closed: 'Đã đóng lại rồi' },
    };
    const source = [
      "const t = useTranslations('shop');",
      "const tState = useTranslations('state');",
      'export const A = () => <h3 className="text-xs font-medium uppercase text-muted-foreground">{t(\'orders\')}</h3>;',
      'export const B = () => <h3 className="text-xs uppercase">{t(\'code\')}</h3>;',
      'export const C = () => <h3 className="text-xs uppercase">{t(\'pair\')}</h3>;',
      'export const D = () => <h3 className="text-xs uppercase">{t(\'args\', { count: 2, unit: \'cái\' })}</h3>;',
      'export const E = () => <h3 className="text-xs first-letter:uppercase">{t(\'orders\')}</h3>;',
      'export const F = () => <h3 className="text-xs font-medium">{t(\'orders\')}</h3>;',
      // A wrapper the file did not declare with useTranslations, a computed key, and a field that holds no catalog text.
      'export const G = () => <h3 className="text-xs uppercase">{wrapped(\'preview\')}</h3>;',
      'export const H = () => <h3 className="text-xs uppercase">{tState(status)}</h3>;',
      'export const I = () => <input className="font-mono uppercase" value={t(\'orders\')} />;',
    ].join('\n');
    expect(capsHits('routes/fixture.tsx', source, catalog).map((h) => h.key)).toEqual(['shop.orders', 'shop.import.preview', 'state.closed']);
  });

  it('counts words without ICU arguments', () => {
    expect(wordCount('Cuộc họp')).toBe(2);
    expect(wordCount('Ghi chú của tôi')).toBe(4);
    expect(wordCount('{count} việc')).toBe(1);
    expect(wordCount('{count, plural, one {# việc} other {# việc}} hôm nay')).toBe(2);
  });
});
