// An amount field (#1391): as typed while it has the focus, grouped as the reader's language groups digits otherwise.
// The value the form keeps is what was typed; normalizeAmount reads either back as the same digits.
import { useState, type ComponentProps } from 'react';
import { Input } from '@ludy/ui/components/input';
import { useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import { groupAmount } from '../lib/amount-input.ts';
import { minorUnitsOf } from '../lib/vouchers.ts';

type Passed = Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'type'>;

export function AmountInput({
  value,
  onChange,
  onFocus,
  onBlur,
  inputMode,
  currency,
  ...props
}: Passed & { value: string; onChange: (value: string) => void; currency?: string | undefined }) {
  const { locale } = useLocaleSetting();
  const orgCurrency = useOrgCurrency();
  const resolvedCurrency = currency && currency.trim() !== '' ? currency : orgCurrency;
  const resolvedInputMode = inputMode ?? (minorUnitsOf(resolvedCurrency) > 0 ? 'decimal' : 'numeric');
  const [focused, setFocused] = useState(false);
  return (
    <Input
      {...props}
      inputMode={resolvedInputMode}
      autoComplete="off"
      value={focused ? value : groupAmount(value, locale, resolvedCurrency)}
      onChange={(e) => onChange(e.target.value)}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur?.(e);
      }}
    />
  );
}
