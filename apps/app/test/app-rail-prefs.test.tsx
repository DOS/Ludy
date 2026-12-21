// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { useAppRailCollapsed, readAppRailCollapsed, setAppRailCollapsed } from '../src/lib/app-rail-prefs.ts';

function TestComponent() {
  const [collapsed] = useAppRailCollapsed();
  return <div data-collapsed={String(collapsed)} />;
}

describe('app-rail-prefs', () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
        clear: () => store.clear(),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads 1 as true and 0 as false from localStorage', () => {
    store.set('ludy-app-rail-collapsed', '0');
    expect(readAppRailCollapsed()).toBe(false);
    
    store.set('ludy-app-rail-collapsed', '1');
    expect(readAppRailCollapsed()).toBe(true);
  });

  it('writes to localStorage when setAppRailCollapsed is called', () => {
    setAppRailCollapsed(false);
    expect(store.get('ludy-app-rail-collapsed')).toBe('0');

    setAppRailCollapsed(true);
    expect(store.get('ludy-app-rail-collapsed')).toBe('1');
  });

  it('SSR render uses true as default getServerSnapshot value', () => {
    store.set('ludy-app-rail-collapsed', '0');
    const html = renderToStaticMarkup(<TestComponent />);
    expect(html).toBe('<div data-collapsed="true"></div>');
  });
});
