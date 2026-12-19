// SPDX-License-Identifier: AGPL-3.0-only
// A quantity or a unit price field (#8169): the reader types the number their way ("1.500.000", "1,5" in Vietnamese), the form keeps what was
// typed, and the field says what the app understood when it differs, or that it cannot tell (never a guess). `AmountInput` stays whole-dong only.
import { useId, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@ludy/ui/components/input';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { readDecimal, showDecimal } from '../lib/decimal-input.ts';

type Passed = Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'type' | 'inputMode'>;

export function DecimalInput({ value, onChange, signed = false, ...props }: Passed & { value: string; onChange: (value: string) => void; signed?: boolean }) {
  const t = useTranslations('decimalInput');
  const { locale } = useLocaleSetting();
  const noteId = useId();
  const read = readDecimal(value, locale, { signed });
  const understood = read.kind === 'ok' ? showDecimal(read.value, locale) : null;
  const note = read.kind === 'unclear' ? t('unclear') : understood !== null && understood !== value.trim() ? t('understood', { value: understood }) : null;
  const describedBy = [props['aria-describedby'], note !== null ? noteId : null].filter(Boolean).join(' ') || undefined;
  return (
    <>
      <Input
        {...props}
        inputMode={signed ? 'text' : 'decimal'}
        autoComplete="off"
        value={value}
        aria-invalid={props['aria-invalid'] === true || read.kind === 'unclear' ? true : props['aria-invalid']}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.value)}
      />
      {note !== null && (
        <p id={noteId} data-testid="decimal-input-note" className={`mt-1 text-xs ${read.kind === 'unclear' ? 'text-warning' : 'text-subtle-foreground'}`}>
          {note}
        </p>
      )}
    </>
  );
}
