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

// The index just past the `}` that closes the `{` at `from`.
function closingBrace(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (text.charAt(i) === '{') depth += 1;
    if (text.charAt(i) === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

// The text a reader can see in a message, as its longest reading: a plain argument is not text, and a `plural` or `select`
// argument shows the branch with the most words (`{n, plural, one {# mục cần xem} other {# mục cần xem}}` shows "mục cần xem").
function visibleText(message: string): string {
  let out = '';
  for (let i = 0; i < message.length; ) {
    if (message.charAt(i) !== '{') {
      out += message.charAt(i);
      i += 1;
      continue;
    }
    const end = closingBrace(message, i);
    const inner = message.slice(i + 1, end - 1);
    const kind = /^\s*\w+\s*,\s*(?:plural|select|selectordinal)\s*,/.exec(inner);
    let best = '';
    if (kind) {
      const branches = inner.slice(kind[0].length);
      for (let j = 0; j < branches.length; ) {
        const open = branches.indexOf('{', j);
        if (open < 0) break;
        const close = closingBrace(branches, open);
        const text = visibleText(branches.slice(open + 1, close - 1));
        if (wordCount(text) > wordCount(best)) best = text;
        j = close;
      }
    }
    out += ` ${best} `;
    i = end;
  }
  return out;
}

// The words of a message, as a reader counts them: a token with no letter is not one.
function wordCount(message: string): number {
  return visibleText(message)
    .split(/\s+/)
    .filter((token) => /\p{L}/u.test(token)).length;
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

// The index of the `</tag>` that closes the element whose opening tag ended at `from`: a nested element of the same name is skipped.
function closingTag(text: string, tag: string, from: number): number {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let depth = 1;
  for (const m of text.slice(from).matchAll(new RegExp(`<(/?)${escaped}(?=[\\s>/])`, 'g'))) {
    const at = from + m.index;
    if (m[1] === '/') {
      depth -= 1;
      if (depth === 0) return at;
    } else {
      const end = openingEnd(text, at + m[0].length);
      if (end > 0 && text.charAt(end - 2) !== '/') depth += 1;
    }
  }
  return text.length;
}

// What an element of capitals shows: its children, or for a self-closing one (an `input`) the attributes that are drawn as text.
function shownCode(source: string, open: number, end: number, tag: string): string {
  if (source.charAt(end - 2) !== '/') return source.slice(end, closingTag(source, tag, end));
  return [...source.slice(open, end).matchAll(/\b(?:value|defaultValue|placeholder)=\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => m[1]).join(' ');
}

// Every catalog key with more than two Vietnamese words in an element of `source` that is set in capitals.
function capsHits(file: string, source: string, catalog: Catalog): Hit[] {
  const declared = [...source.matchAll(/\bconst\s+(\w+)\s*=\s*useTranslations\(\s*(?:'([^']*)')?\s*\)/g)].map((m) => ({
    name: m[1] as string,
    namespace: m[2] ?? '',
    at: m.index,
  }));
  const prefix = (namespace: string) => (namespace ? `${namespace}.` : '');
  const hits: Hit[] = [];
  for (const match of source.matchAll(BARE_UPPERCASE)) {
    const open = source.lastIndexOf('<', match.index);
    const tag = open < 0 ? null : /^<([\w.]+)/.exec(source.slice(open, open + 60));
    if (!tag) continue;
    const end = openingEnd(source, open + tag[0].length);
    // A class that is not on an element's own opening tag (a constant, a helper) is not read here.
    if (end < 0 || match.index >= end) continue;
    const shown = shownCode(source, open, end, tag[1] as string);
    // `fn('key'`, `fn(\`prefix.${x}\``, or `fn(x`: the key is a literal, a template with a static prefix, or computed.
    for (const call of shown.matchAll(/\b(\w+)\(\s*(?:(['"`])([\w.]*)(\2|\$\{))?/g)) {
      const fn = call[1] as string;
      const own = declared.filter((d) => d.name === fn && d.at < match.index).at(-1);
      const literal = call[4] !== undefined && call[4] === call[2] ? call[3] : undefined;
      // A key that is computed (`tStatus(item.status)`, `t(\`status.${s}\`)`) on a translator the file declared: any message of the
      // group it names could show, the group being the namespace or the static prefix of the key up to its last dot.
      if (literal === undefined) {
        if (!own) continue;
        const staticKey = call[4] === '${' ? (call[3] ?? '') : '';
        const group = `${prefix(own.namespace)}${staticKey.includes('.') ? staticKey.slice(0, staticKey.lastIndexOf('.')) : ''}`.replace(/\.$/, '');
        for (const [name, value] of entries(catalog, group).messages) {
          if (wordCount(value) > 2) hits.push({ file, key: `${prefix(group)}${name}`, words: wordCount(value), text: value });
        }
        continue;
      }
      // The translator is declared: its namespace. Otherwise (a wrapper, a prop), or when its namespace does not hold the key (a
      // component that takes `t` as a prop for another namespace): the namespaces the file declares, and the groups one level below
      // each (`notes.import.<key>` for a wrapper that adds `import.`).
      const direct = own ? [`${prefix(own.namespace)}${literal}`] : [];
      const spread = declared.flatMap((d) => [`${prefix(d.namespace)}${literal}`, ...entries(catalog, d.namespace).groups.map((g) => `${prefix(d.namespace)}${g}.${literal}`)]);
      const paths = direct.some((p) => lookup(catalog, p) !== undefined) ? direct : spread;
      let text = '';
      let path = literal;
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
      shop: {
        orders: 'Đơn hàng đang chờ',
        code: 'Mã',
        pair: 'Cuộc họp',
        args: 'Tổng {count} {unit}',
        items: '{count, plural, one {# mục cần xem} other {# mục cần xem}}',
        import: { preview: 'Xem trước khi nhập' },
      },
      state: { open: 'Đang mở', closed: 'Đã đóng lại rồi', status: { late: 'Quá hạn rất lâu' } },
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
      // A wrapper the file did not declare with useTranslations (one group down), a computed key, and an input that shows a message.
      'export const G = () => <h3 className="text-xs uppercase">{wrapped(\'preview\')}</h3>;',
      'export const H = () => <h3 className="text-xs uppercase">{tState(status)}</h3>;',
      'export const I = () => <input className="font-mono uppercase" value={t(\'orders\')} />;',
      // A label after a nested element of the same name, a computed key under a static prefix, a plural, and a key outside the translator's namespace.
      'export const J = () => <div className="uppercase"><div>PDF</div><span>{t(\'orders\')}</span></div>;',
      'export const K = () => <h3 className="text-xs uppercase">{tState(`status.${late}`)}</h3>;',
      'export const L = () => <h3 className="text-xs uppercase">{t(\'items\', { count: 3 })}</h3>;',
      'export const M = () => <h3 className="text-xs uppercase">{tState(\'orders\')}</h3>;',
      // A code in an input is left alone.
      'export const N = () => <input className="font-mono uppercase" value={code} />;',
    ].join('\n');
    expect(capsHits('routes/fixture.tsx', source, catalog).map((h) => h.key)).toEqual([
      'shop.orders',
      'shop.import.preview',
      'state.closed',
      'shop.orders',
      'shop.orders',
      'state.status.late',
      'shop.items',
      'shop.orders',
    ]);
  });

  it('counts the words a message shows, longest plural branch included', () => {
    expect(wordCount('Cuộc họp')).toBe(2);
    expect(wordCount('Ghi chú của tôi')).toBe(4);
    expect(wordCount('{count} việc')).toBe(1);
    expect(wordCount('{count, plural, one {# việc} other {# việc}} hôm nay')).toBe(3);
    expect(wordCount('{n, plural, one {# mục cần xem} other {# mục}}')).toBe(3);
    expect(wordCount('{kind, select, a {Một hai} other {Một}} ba')).toBe(3);
  });
});
