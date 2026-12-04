// SPDX-License-Identifier: AGPL-3.0-only
// A guard (DESIGN.md 7, #6261): an icon-only button carries an accessible name. The icon sizes draw no text, so a button of `size="icon"` without `aria-label`, `aria-labelledby` or `title` is announced as "button" and nothing else.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { unnamedIconButtons } from './icon-button-names.ts';

const SRC = join(import.meta.dirname, '..', 'src');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith('.tsx') ? [join(dir, entry.name)] : []));

describe('the scan', () => {
  it('finds an icon button with no name, on the line of its tag', () => {
    const source = ['export const A = () => (', '  <div>', '    <Button type="button" size="icon-sm" variant="ghost" onClick={() => go()}>', '      <TrashIcon />', '    </Button>', '  </div>', ');'].join('\n');
    expect(unnamedIconButtons(source)).toEqual([3]);
  });

  it('accepts a name given as aria-label, aria-labelledby or title, and spread props', () => {
    for (const named of [
      '<Button size="icon" aria-label={t("close")} onClick={() => a > b} />',
      '<Button size="icon-sm" aria-labelledby={id} />',
      '<button type="button" size="icon" title="Close" />',
      '<Button size="icon" {...rest} />',
    ]) expect(unnamedIconButtons(named), named).toEqual([]);
  });

  it('is not fooled by an arrow function or a template in an earlier attribute, and ignores buttons with text', () => {
    expect(unnamedIconButtons('<Button size="icon" onClick={() => void run(`a>b`)} />')).toEqual([1]);
    expect(unnamedIconButtons('<Button size="sm" onClick={() => go()}>Lưu</Button>')).toEqual([]);
  });

  it('finds a link drawn as an icon button', () => {
    expect(unnamedIconButtons("<Link to=\"/x\" className={buttonVariants({ variant: 'ghost', size: 'icon' })}><XIcon /></Link>")).toEqual([1]);
    expect(unnamedIconButtons("<Link to=\"/x\" aria-label=\"Đóng\" className={buttonVariants({ size: 'icon' })}><XIcon /></Link>")).toEqual([]);
  });
});

describe('the scan, on what a lax one would let through', () => {
  it('sees a size set by an expression', () => {
    for (const source of ["<Button size={wide ? 'sm' : 'icon'} />", '<Button size={`icon-sm`} />', "<Button size={x ? 'icon-sm' : 'sm'} variant=\"ghost\" />"]) expect(unnamedIconButtons(source), source).toEqual([1]);
    expect(unnamedIconButtons('<Button size={size} />')).toEqual([]);
  });

  it('does not take another attribute\'s name, a data-title, or a name in a nested expression for the button\'s own', () => {
    for (const source of [
      '<Button size="icon" data-title="x" />',
      '<Button size="icon" icon={<X aria-label="a" />} />',
      '<Button size="icon" tip={<Tooltip title="x" />} />',
      '<Button size="icon" style={{ ...a }} />',
      '<Button size="icon" className={cn({ ...x })} />',
      '<Button size="icon" className="aria-label=x" />',
    ]) expect(unnamedIconButtons(source), source).toEqual([1]);
  });

  it('does not take an empty name for a name', () => {
    expect(unnamedIconButtons('<Button size="icon" aria-label="" />')).toEqual([1]);
    expect(unnamedIconButtons('<Button size="icon" aria-label={undefined} />')).toEqual([1]);
    expect(unnamedIconButtons('<Button size="icon" aria-label={label} />')).toEqual([]);
  });

  it('does not flag a link for a size in an unrelated attribute', () => {
    expect(unnamedIconButtons("<Link to=\"/x\" search={{ size: 'icon' }} />")).toEqual([]);
  });
});

describe('the app', () => {
  it('has no icon-only button without an accessible name', () => {
    const found = sources(SRC).flatMap((file) => unnamedIconButtons(readFileSync(file, 'utf8')).map((line) => `${relative(SRC, file)}:${line}`));
    expect(found, `Give each an aria-label (DESIGN.md 7): ${found.join(', ')}`).toEqual([]);
  });
});
