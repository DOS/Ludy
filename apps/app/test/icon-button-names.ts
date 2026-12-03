// SPDX-License-Identifier: AGPL-3.0-only
// The scan behind the guard "an icon-only button carries an accessible name" (DESIGN.md 7: "icon-only buttons have `aria-label`"; 4.1: the icon sizes). It reads the JSX of a source file and returns the
// line of every `<Button ... size="icon...">`, `<button ... size="icon...">` or link drawn as an icon button (`buttonVariants({ size: 'icon...' })`) whose opening tag has no `aria-label`, `aria-labelledby` or
// `title`, and no spread of props that may carry one.

// The end of the opening tag that starts at `from` (the index of `<`): the first `>` outside braces and quotes.
function tagEnd(source: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || (ch === '`' && depth > 0)) quote = ch;
    else if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (ch === '>' && depth === 0 && source[i - 1] !== '=') return i;
  }
  return -1;
}

export function unnamedIconButtons(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(/<(Button|button|Link|a)\b/g)) {
    const start = match.index ?? 0;
    const end = tagEnd(source, start);
    if (end < 0) continue;
    const tag = source.slice(start, end + 1);
    if (!/\bsize=(?:"icon[^"]*"|\{\s*['"]icon)|\bsize:\s*['"]icon/.test(tag)) continue;
    if (/\baria-label(?:ledby)?=|\btitle=|\{\.\.\./.test(tag)) continue;
    lines.push(source.slice(0, start).split('\n').length);
  }
  return lines;
}
