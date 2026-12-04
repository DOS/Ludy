// SPDX-License-Identifier: AGPL-3.0-only
// Checkbox primitive (DESIGN.md 3.x, 7; #6242): the box stays 16 px, its extended hit area is 40 x 32 px from `md` up and 44 x 44 px under the phone breakpoint,
// so a row's select box meets the same 44 px target as every button, tab, input and select.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Checkbox } from '../src/components/checkbox.tsx';

describe('Checkbox', () => {
  it('keeps a 16 px box with a 40 x 32 px hit area on desktop and a 44 x 44 px one under md', () => {
    const markup = renderToStaticMarkup(createElement(Checkbox, { 'aria-label': 'Select row' }));
    expect(markup).toContain('size-4');
    expect(markup).toContain('after:-inset-x-3');
    expect(markup).toContain('after:-inset-y-2');
    // 16 px box + 2 x 14 px = 44 px each way.
    expect(markup).toContain('max-md:after:-inset-3.5');
  });
});
