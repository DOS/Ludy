// SPDX-License-Identifier: AGPL-3.0-only
// How many days the suppliers take to deliver (#7283, plan 8.6, #2685): one line on the stock screen for owners and admins, with a number field to change it. The running-low list reads it;
// 14 days until an owner sets another. The server enforces the role (R1 command) and the 1 to 90 bound; the field refuses a value outside it before sending.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { STOCK_LEAD_DAYS_DEFAULT, STOCK_LEAD_DAYS_MAX } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

/** The whole number of days a field holds, or null when it is empty, not a whole number or outside 1 to STOCK_LEAD_DAYS_MAX. */
export function parseLeadDays(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[0-9]{1,3}$/.test(trimmed)) return null;
  const days = Number(trimmed);
  return days >= 1 && days <= STOCK_LEAD_DAYS_MAX ? days : null;
}

export function StockLeadTime({ ready }: { ready: boolean }) {
  const t = useTranslations('stock.leadTime');
  const tc = useTranslations('common');
  const setting = useQuery({ ...orpc.stock.settings.get.queryOptions(), enabled: ready });
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const changeButton = useRef<HTMLButtonElement>(null);
  // The form is gone on the next render, so focus goes back to the "Đổi" button once it is there.
  const closeForm = () => {
    setEditing(false);
    setInvalid(false);
    setTimeout(() => changeButton.current?.focus(), 0);
  };
  const save = useMutation(
    orpc.stock.settings.set.mutationOptions({
      onSuccess: async (saved) => {
        queryClient.setQueryData(orpc.stock.settings.get.queryOptions().queryKey, saved);
        closeForm();
        // The list is worked out from the delivery time, so it is read again.
        await Promise.all([queryClient.invalidateQueries({ queryKey: orpc.stock.settings.get.key() }), queryClient.invalidateQueries({ queryKey: orpc.stock.low.key() })]);
      },
    }),
  );
  const days = setting.data?.leadDays ?? STOCK_LEAD_DAYS_DEFAULT;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next = parseLeadDays(text);
    if (next === null) {
      setInvalid(true);
      input.current?.focus();
      return;
    }
    save.mutate({ leadDays: next });
  };
  return (
    <div className="mb-4 text-sm" data-testid="stock-lead-time">
      {editing ? (
        <form className="flex flex-wrap items-end gap-2" noValidate onSubmit={submit} aria-label={t('label')}>
          <Field label={t('label')} error={invalid ? t('invalid', { max: String(STOCK_LEAD_DAYS_MAX) }) : undefined} className="w-48">
            {(control) => (
              <Input
                {...control}
                ref={input}
                autoFocus
                inputMode="numeric"
                autoComplete="off"
                maxLength={3}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setInvalid(false);
                }}
                data-testid="stock-lead-time-input"
              />
            )}
          </Field>
          <Button type="submit" size="sm" loading={save.isPending} data-testid="stock-lead-time-save">
            {t('save')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={save.isPending}
            onClick={() => {
              closeForm();
              save.reset();
            }}
          >
            {tc('cancel')}
          </Button>
        </form>
      ) : (
        <p className="flex flex-wrap items-center gap-2 text-subtle-foreground">
          <span data-testid="stock-lead-time-value">{t('value', { days })}</span>
          <Button
            ref={changeButton}
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setText(String(days));
              setEditing(true);
            }}
            data-testid="stock-lead-time-change"
          >
            {t('change')}
          </Button>
        </p>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </div>
  );
}
