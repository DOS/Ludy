// SPDX-License-Identifier: AGPL-3.0-only
// The time zone picker of the public booking page (#13817): the list and its search, then the control itself mounted, with the keyboard and a click.
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { searchZones, zoneChoices, zoneSearchIndex } from '../src/lib/booking-zones.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/popover', async () => {
  const React = await import('react');
  const Ctx = React.createContext<{ open: boolean; setOpen: (next: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Popover: ({ open, onOpenChange, children }: { open: boolean; onOpenChange: (next: boolean) => void; children?: ReactNode }) =>
      React.createElement(Ctx.Provider, { value: { open, setOpen: onOpenChange } }, children),
    PopoverTrigger: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { open, setOpen } = React.useContext(Ctx);
      return React.createElement('button', { ...rest, onClick: () => setOpen(!open) }, children);
    },
    PopoverContent: ({ children }: { children?: ReactNode }) => (React.useContext(Ctx).open ? React.createElement('div', null, children) : null),
  };
});

const NOW = Date.parse('2026-11-02T01:00:00.000Z');
const VIETNAM = 'Asia/Ho_Chi_Minh';

describe('the zones to pick from', () => {
  const choices = zoneChoices('Asia/Tokyo', 'Việt Nam', NOW);
  const index = zoneSearchIndex(choices, 'vi', NOW);
  const found = (query: string) => searchZones(choices, index, query).map((c) => c.label);

  it('lists the device zone first and every zone once, by place and offset, never the IANA name', () => {
    expect(choices[0]).toEqual({ zone: 'Asia/Tokyo', label: 'Tokyo (GMT+9)' });
    expect(new Set(choices.map((c) => c.zone)).size).toBe(choices.length);
    expect(choices.filter((c) => c.label.includes('/') || c.label.includes('_'))).toEqual([]);
  });

  it('finds a zone by place, by the other name of a renamed city, and without accents', () => {
    expect(found('new york')).toEqual(['New York (GMT-5)']);
    expect(found('America/New_York')).toEqual(['New York (GMT-5)']);
    expect(found('kolkata')).toHaveLength(1);
    expect(found('kyiv')).toHaveLength(1);
    expect(found('viet nam')).toContain('Việt Nam (GMT+7)');
    expect(found('zzzz')).toEqual([]);
  });

  it('finds a zone by the name it has today, in the page language', () => {
    const english = zoneSearchIndex(choices, 'en', NOW);
    expect(searchZones(choices, english, 'alaska').map((c) => c.zone)).toContain('America/Anchorage');
    expect(found('nhat ban')).toContain('Tokyo (GMT+9)');
  });

  it('reads an offset as that offset, however it is written', () => {
    for (const query of ['gmt+1', 'UTC+01', '+1', 'UTC+01:00', 'UTC +1']) {
      const labels = found(query);
      expect(labels).toContain('Paris (GMT+1)');
      expect(labels.every((l) => l.endsWith('(GMT+1)'))).toBe(true);
    }
  });

  it('finds the zones on Greenwich time and the half-hour offsets', () => {
    for (const query of ['utc', 'gmt+0', 'UTC+00:00']) {
      expect(found(query)).toContain('London (GMT)');
      expect(found(query).every((l) => l.endsWith('(GMT)'))).toBe(true);
    }
    expect(found('utc+5:30')).toEqual(found('gmt+5:30'));
    expect(found('utc+5:30').length).toBeGreaterThan(0);
  });

  it('offers a short list where the browser cannot list its zones', () => {
    const original = Intl.supportedValuesOf;
    Object.defineProperty(Intl, 'supportedValuesOf', { value: undefined, configurable: true, writable: true });
    try {
      const labels = zoneChoices('Asia/Saigon', 'Việt Nam', NOW).map((c) => c.label);
      expect(labels[0]).toBe('Việt Nam (GMT+7)');
      expect(labels.filter((l) => l.startsWith('Việt Nam'))).toHaveLength(1);
      expect(labels).toContain('New York (GMT-5)');
    } finally {
      Object.defineProperty(Intl, 'supportedValuesOf', { value: original, configurable: true, writable: true });
    }
  });
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();
const { BookingZonePicker } = await import('../src/components/booking-zone-picker.tsx');

describe('the time zone picker', () => {
  const dom = createScopedDomHarness();
  const setValue = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
  afterEach(() => dom.teardownScopedDom());

  it('opens on the zone in use, searches, and picks with Enter or a tap', async () => {
    const body = dom.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
            <BookingZonePicker zone={VIETNAM} detected={VIETNAM} now={NOW} onChange={onChange} />
          </IntlProvider>
        </I18nProvider>,
      );
    });
    const trigger = container.querySelector('[data-testid="booking-zone-trigger"]')!;
    const search = () => container.querySelector('[data-testid="booking-zone-search"]');
    const click = (node: FakeDomNode) => act(async () => void node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true }));
    const type = (text: string) =>
      act(async () => {
        const input = search()!;
        input.type = 'text';
        setValue.call(input, text);
        input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
      });
    const press = (key: string, more: Record<string, unknown> = {}) =>
      act(async () => void search()!.dispatchEvent({ type: 'keydown', key, bubbles: true, cancelable: true, ...more }));

    expect(trigger.textContent).toContain('Việt Nam (GMT+7)');
    expect(trigger.className).toContain('min-h-11');
    expect(search()).toBeNull();

    // Enter with nothing typed keeps the zone in use.
    await click(trigger);
    await press('Enter');
    expect(onChange).toHaveBeenLastCalledWith(VIETNAM);
    expect(search()).toBeNull();

    // Enter while an input method composes a word picks nothing; after it, the first match.
    await click(trigger);
    await type('tokyo');
    onChange.mockClear();
    await press('Enter', { keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
    await press('Enter');
    expect(onChange).toHaveBeenLastCalledWith('Asia/Tokyo');

    await click(trigger);
    await type('new york');
    const options = container.querySelectorAll('[role="option"]');
    expect(options).toHaveLength(1);
    await click(options[0]!);
    expect(onChange).toHaveBeenLastCalledWith('America/New_York');

    // No match says so, and Enter then does nothing.
    await click(trigger);
    await type('zzzz');
    onChange.mockClear();
    await press('Enter');
    expect(onChange).not.toHaveBeenCalled();
    expect(container.textContent).toContain(catalog('vi').booking.zonePicker.none);
  });
});
