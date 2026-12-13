// SPDX-License-Identifier: AGPL-3.0-only
// Shared Spinner accessibility (#8205): never hard-code English "Loading" or repeat role="status" on bare spinners.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Spinner } from '../src/components/spinner.tsx';

describe('Spinner accessibility', () => {
  it('is decorative by default with no English Loading label and no role="status"', () => {
    const html = renderToStaticMarkup(createElement(Spinner));
    expect(html).toContain('data-slot="spinner"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('aria-label');
    expect(html).not.toContain('Loading');
  });

  it('announces as role="status" only when an explicit label prop is provided', () => {
    const html = renderToStaticMarkup(createElement(Spinner, { label: 'Đang tải' }));
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Đang tải"');
    expect(html).not.toContain('aria-hidden="true"');
  });

  it('supports a localized aria-label without forcing role="status" on every spinner', () => {
    const html = renderToStaticMarkup(createElement(Spinner, { 'aria-label': 'Đang tải' }));
    expect(html).toContain('aria-label="Đang tải"');
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('aria-hidden="true"');
  });

  it('stays hidden from assistive tech when aria-hidden is set', () => {
    const html = renderToStaticMarkup(createElement(Spinner, { 'aria-hidden': true, 'aria-label': 'Đang tải' }));
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('aria-label');
    expect(html).not.toContain('role="status"');
  });
});
