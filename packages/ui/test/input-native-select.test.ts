// SPDX-License-Identifier: AGPL-3.0-only
// Input and NativeSelect primitives (DESIGN.md 4.2, 7): compact desktop heights (h-8 / h-7) and >= 44px touch targets
// under the phone breakpoint (max-md:min-h-11) built into the primitives themselves.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Input } from '../src/components/input.tsx';
import { NativeSelect, NativeSelectOption } from '../src/components/native-select.tsx';

const globalsCss = readFileSync(fileURLToPath(new URL('../src/styles/globals.css', import.meta.url)), 'utf8');

describe('Input and NativeSelect mobile touch parity', () => {
  it('enforces max-md:min-h-11 on Input while keeping desktop h-8', () => {
    const markup = renderToStaticMarkup(createElement(Input, { 'aria-label': 'Tax code' }));
    expect(markup).toContain('data-slot="input"');
    expect(markup).toContain('h-8');
    expect(markup).toContain('max-md:min-h-11');
  });

  it('enforces max-md:min-h-11 directly on the select element for both default and sm sizes', () => {
    for (const size of ['default', 'sm'] as const) {
      const markup = renderToStaticMarkup(
        createElement(
          NativeSelect,
          { size, 'aria-label': 'Status' },
          createElement(NativeSelectOption, { value: 'all' }, 'All'),
        ),
      );
      const selectTag = /<select [^>]*>/.exec(markup)?.[0] ?? '';
      expect(selectTag, size).toContain('block');
      expect(selectTag, size).toContain('h-8');
      expect(selectTag, size).toContain('max-md:h-11');
      expect(selectTag, size).toContain('max-md:min-h-11');
      expect(selectTag, size).toContain('leading-5');
      expect(selectTag, size).toContain('max-md:py-[calc(0.75rem-1px)]');
      expect(selectTag, size).toContain('data-[size=sm]:h-7');
      expect(selectTag, size).toContain('max-md:data-[size=sm]:h-11');
      expect(selectTag, size).toContain('max-md:data-[size=sm]:py-[calc(0.75rem-1px)]');
      expect(selectTag, size).toContain('appearance-none');
      expect(selectTag, size).toContain('[-webkit-appearance:none]');
      expect(selectTag, size).toContain('[&amp;::picker-icon]:hidden');
      expect(selectTag, size).toContain('[&amp;::-ms-expand]:hidden');
      expect(selectTag, size).toContain('whitespace-nowrap');
      expect(selectTag, size).toContain('overflow-hidden');
      expect(selectTag, size).toContain('text-ellipsis');
    }
  });

  it('suppresses browser native select carets in globals.css so only the custom chevron renders', () => {
    expect(globalsCss).toMatch(/select\[data-slot='native-select'\]\s*\{[^}]*?appearance:\s*none;/);
    expect(globalsCss).toMatch(/select\[data-slot='native-select'\]\s*\{[^}]*?-webkit-appearance:\s*none;/);
    expect(globalsCss).toMatch(/select\[data-slot='native-select'\]\s*\{[^}]*?-moz-appearance:\s*none;/);
    expect(globalsCss).toMatch(/select\[data-slot='native-select'\]\s*\{[^}]*?background-image:\s*none;/);
  });
});
