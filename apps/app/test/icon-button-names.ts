// SPDX-License-Identifier: AGPL-3.0-only
// The scan behind the guard "an icon-only button carries an accessible name" (DESIGN.md 7: "icon-only buttons have `aria-label`"; 4.1: the icon sizes). It reads the JSX of a source file and returns the
// line of every `<Button>` or `<button>` of an icon size (`size="icon..."`, or `size={...}` holding an `icon` literal), and of every `<Link>` or `<a>` drawn as one (a `className` that calls `buttonVariants` with an
// icon size), that has no name among its own attributes: a non-empty `aria-label`, `aria-labelledby` or `title`, or a spread of props that may carry one. Only the tag's own top-level attributes count: a name
// inside another attribute's expression (an icon's `aria-label`, a tooltip's `title`) names something else.

interface Attribute {
  name: string;
  value: string | null;
}

// The attributes of the opening tag that starts at `from` (the index of `<`), and the index of its closing `>`; a spread is an attribute named `...`.
function openingTag(source: string, from: number): { attributes: Attribute[]; end: number } | null {
  const attributes: Attribute[] = [];
  let i = from + 1;
  while (i < source.length && /[\w.]/.test(source[i] as string)) i += 1;
  while (i < source.length) {
    while (/\s/.test(source[i] as string)) i += 1;
    const ch = source[i];
    if (ch === '>') return { attributes, end: i };
    if (ch === '/') {
      i += 1;
      continue;
    }
    if (ch === '{') {
      const close = balanced(source, i);
      if (close < 0) return null;
      attributes.push({ name: source.slice(i + 1, i + 4) === '...' ? '...' : '{}', value: source.slice(i, close + 1) });
      i = close + 1;
      continue;
    }
    const name = /^[A-Za-z_:][\w:.-]*/.exec(source.slice(i, i + 80))?.[0];
    if (name === undefined) return null;
    i += name.length;
    while (/\s/.test(source[i] as string)) i += 1;
    if (source[i] !== '=') {
      attributes.push({ name, value: null });
      continue;
    }
    i += 1;
    while (/\s/.test(source[i] as string)) i += 1;
    if (source[i] === '"' || source[i] === "'") {
      const close = source.indexOf(source[i] as string, i + 1);
      if (close < 0) return null;
      attributes.push({ name, value: source.slice(i, close + 1) });
      i = close + 1;
    } else if (source[i] === '{') {
      const close = balanced(source, i);
      if (close < 0) return null;
      attributes.push({ name, value: source.slice(i, close + 1) });
      i = close + 1;
    } else return null;
  }
  return null;
}

// The index of the `}` that closes the `{` at `from`, outside strings and templates.
function balanced(source: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const ICON_LITERAL = /['"`]icon[\w-]*['"`]/;
const EMPTY = /^(?:""|''|\{\s*(?:""|''|``|undefined|null)\s*\})$/;

export function unnamedIconButtons(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(/<(Button|button|Link|a)(?=[\s/>])/g)) {
    const start = match.index ?? 0;
    const tag = openingTag(source, start);
    if (tag === null) continue;
    const isButton = match[1] === 'Button' || match[1] === 'button';
    const size = tag.attributes.find((a) => a.name === 'size')?.value ?? null;
    const className = tag.attributes.find((a) => a.name === 'className')?.value ?? '';
    const icon = isButton ? size !== null && ICON_LITERAL.test(size) : /buttonVariants\([^)]*\bsize:\s*['"`]icon/.test(className);
    if (!icon) continue;
    const named = tag.attributes.some((a) => a.name === '...' || (['aria-label', 'aria-labelledby', 'title'].includes(a.name) && a.value !== null && !EMPTY.test(a.value)));
    if (!named) lines.push(source.slice(0, start).split('\n').length);
  }
  return lines;
}
