// SPDX-License-Identifier: AGPL-3.0-only
// The bank picker's empty choice (#6732): it reads "Choose a bank" where a bank is still to be picked, and says what the caller names where leaving it empty means something else (the bank of a recorded account number,
// where it means no bank is kept); and the change dialog's hint tells the person that choice exists, in both languages.
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VN_BANKS } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/popover', async () => {
  const React = await import('react');
  const PopoverCtx = React.createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open: controlledOpen,
      defaultOpen = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      defaultOpen?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
      const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
      const setOpen = (next: boolean) => {
        setUncontrolledOpen(next);
        onOpenChange?.(next);
      };
      return React.createElement(PopoverCtx.Provider, { value: { open, setOpen } }, children);
    },
    PopoverTrigger: ({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: (e: MouseEvent) => void;
    } & Record<string, unknown>) => {
      const { open, setOpen } = React.useContext(PopoverCtx);
      return React.createElement(
        'button',
        {
          ...rest,
          onClick: (e: MouseEvent) => {
            onClick?.(e);
            setOpen(!open);
          },
        },
        children,
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { open } = React.useContext(PopoverCtx);
      return open ? React.createElement('div', { 'data-slot': 'popover-content', ...rest }, children) : null;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BankSelect } = await import('../src/components/bank-select.tsx');

const render = (props: { value: string; emptyLabel?: string; variant?: 'stacked' | 'combobox' }) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
      <BankSelect id="bank" onChange={() => undefined} {...props} />
    </IntlProvider>,
  );

describe('BankSelect empty choice', () => {
  it('reads "Choose a bank" by default and the caller\'s words when given', () => {
    expect(render({ value: '' })).toContain(`>${en.hrEmployees.bankChoose}</option>`);
    const none = render({ value: '', emptyLabel: en.bankAccountNumbers.noBank });
    expect(none).toContain(`>${en.bankAccountNumbers.noBank}</option>`);
    expect(none).not.toContain(en.hrEmployees.bankChoose);
  });

  it('keeps the chosen bank selected next to the empty choice', () => {
    expect(render({ value: 'VCB', emptyLabel: en.bankAccountNumbers.noBank })).toMatch(/<option[^>]*value="VCB"[^>]*selected=""/);
  });

  it('is named in the hint of the change dialog, in both languages', () => {
    for (const messages of [en, viMessages]) expect(messages.bankAccountNumbers.changeBankHint).toContain(messages.bankAccountNumbers.noBank);
  });
});

describe('BankSelect combobox variant (#11743)', () => {
  const domHarness = createScopedDomHarness();
  const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders a single accessible combobox trigger without stacked native select and filters/selects a bank cleanly', async () => {
    const ssrHtml = render({ value: '', variant: 'combobox' });
    expect(ssrHtml).toContain('data-testid="hr-bank-combobox-trigger"');
    expect(ssrHtml).toContain('aria-haspopup="listbox"');
    expect(ssrHtml).toContain('max-md:min-h-11');
    expect(ssrHtml).not.toContain('data-testid="hr-bank-select"');

    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
          <BankSelect id="hr-add-bank" variant="combobox" value="" onChange={onChange} />
        </IntlProvider>,
      );
    });

    const trigger = container.querySelector('[data-testid="hr-bank-combobox-trigger"]')!;
    expect(trigger).toBeTruthy();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="hr-bank-search"]')).toBeNull();

    // Open combobox popover.
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const searchInput = container.querySelector('[data-testid="hr-bank-search"]')!;
    expect(searchInput).toBeTruthy();

    // Filter for Vietcombank and select via click.
    await act(async () => {
      searchInput.type = 'text';
      valueSetter.call(searchInput, 'vietcombank');
      searchInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
    const vcbOption = container.querySelector('[data-testid="hr-bank-option-VCB"]')!;
    expect(vcbOption).toBeTruthy();
    await act(async () => {
      vcbOption.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onChange).toHaveBeenCalledWith('VCB');
    expect(container.querySelector('[data-testid="hr-bank-search"]')).toBeNull();

    // Reopen, test Enter selects active match, and Escape closes popover while resetting search query.
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const reopenedSearch = container.querySelector('[data-testid="hr-bank-search"]')!;
    await act(async () => {
      reopenedSearch.type = 'text';
      valueSetter.call(reopenedSearch, 'techcombank');
      reopenedSearch.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
    await act(async () => {
      reopenedSearch.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(onChange).toHaveBeenCalledWith('TCB');
    expect(container.querySelector('[data-testid="hr-bank-search"]')).toBeNull();

    await act(async () => {
      trigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const escSearch = container.querySelector('[data-testid="hr-bank-search"]')!;
    await act(async () => {
      escSearch.type = 'text';
      valueSetter.call(escSearch, 'mb');
      escSearch.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
    await act(async () => {
      escSearch.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="hr-bank-search"]')).toBeNull();

    // Reopening after Escape has cleared query, and pressing Enter without ArrowDown/typing does not select a bank when value="".
    onChange.mockClear();
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const cleanSearch = container.querySelector('[data-testid="hr-bank-search"]')!;
    expect(cleanSearch.value).toBe('');
    await act(async () => {
      cleanSearch.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(onChange).not.toHaveBeenCalled();

    // ArrowDown highlights first option and calls scrollIntoView({ block: 'nearest' }).
    const firstOpt = container.querySelector(`[data-testid="hr-bank-option-${VN_BANKS[0]!.code}"]`)!;
    expect(firstOpt).toBeTruthy();
    const scrollSpy = vi.fn();
    (firstOpt as unknown as { scrollIntoView?: (arg?: unknown) => void }).scrollIntoView = scrollSpy;
    await act(async () => {
      cleanSearch.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });

    // When a bank is already chosen, reopening and pressing Enter keeps the chosen bank (never silently picking index 0).
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
          <BankSelect id="hr-add-bank" variant="combobox" value="VCB" onChange={onChange} />
        </IntlProvider>,
      );
    });
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const chosenSearch = container.querySelector('[data-testid="hr-bank-search"]')!;
    await act(async () => {
      chosenSearch.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(onChange).toHaveBeenCalledWith('VCB');
  });
});
