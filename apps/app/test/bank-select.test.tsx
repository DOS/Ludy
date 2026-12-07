// SPDX-License-Identifier: AGPL-3.0-only
// The bank picker's empty choice (#6732): it reads "Choose a bank" where a bank is still to be picked, and says what the caller names where leaving it empty means something else (the bank of a recorded account number,
// where it means no bank is kept); and the change dialog's hint tells the person that choice exists, in both languages.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { BankSelect } from '../src/components/bank-select.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const render = (props: { value: string; emptyLabel?: string }) =>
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
    for (const messages of [en, vi]) expect(messages.bankAccountNumbers.changeBankHint).toContain(messages.bankAccountNumbers.noBank);
  });
});
