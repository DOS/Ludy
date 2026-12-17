// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { useAppRailCollapsed } from '../src/lib/app-rail-prefs.ts';

function TestComponent({ onChange }: { onChange: (v: boolean) => void }) {
  const [collapsed] = useAppRailCollapsed();
  onChange(collapsed);
  return null;
}

describe('app-rail-prefs', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it('reads 1 as true and 0 as false', () => {
    window.localStorage.setItem('ludy-app-rail-collapsed', '0');
    let val = true;
    renderToStaticMarkup(<TestComponent onChange={(v) => { val = v; }} />);
    expect(val).toBe(false);
    
    window.localStorage.setItem('ludy-app-rail-collapsed', '1');
    renderToStaticMarkup(<TestComponent onChange={(v) => { val = v; }} />);
    expect(val).toBe(true);
  });
});
