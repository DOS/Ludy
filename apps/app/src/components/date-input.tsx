// A date or month field that reads dd/mm/yyyy and mm/yyyy whatever the browser's language (#1304). The value in and out
// is ISO, like the native inputs it replaces. Typing a whole, real date sets it at once; a half-typed one marks the field
// invalid and, on leaving it, puts the last value back. A whole date before min or after max marks it invalid too, with
// the bound as dd/mm/yyyy (#1432). The button opens the browser's own picker on a hidden native input, which keeps min
// and max for the picker but belongs to no form, so a submit never stops on that hidden field.
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import { CalendarIcon } from '@ludy/ui/components/calendar-icon';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { dateFieldError, formatDateValue, parseDateText, typedValue, type DateKind } from '../lib/date-input.ts';

// The form attribute of the hidden pickers: an id no element has, so they belong to no form.
export const NO_FORM = 'ludy-picker-without-form';

type Passed = Pick<ComponentProps<'input'>, 'id' | 'required' | 'disabled' | 'readOnly' | 'autoFocus' | 'min' | 'max' | 'aria-label' | 'aria-labelledby' | 'aria-describedby' | 'aria-invalid'>;

export function DateInput({
  kind = 'day',
  value,
  onChange,
  className,
  inputClassName,
  min,
  max,
  keepInvalidOnBlur = false,
  onInvalidChange,
  'aria-invalid': invalid,
  ...props
}: Passed & {
  kind?: DateKind;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  inputClassName?: string;
  keepInvalidOnBlur?: boolean;
  onInvalidChange?: (invalid: boolean) => void;
  'data-testid'?: string | undefined;
}) {
  const t = useTranslations('common');
  const [text, setText] = useState(() => formatDateValue(value, kind));
  const picker = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // A value set from outside (a reset, a prefill, the picker) shows as typed text, unless the text already says it.
  useEffect(() => {
    setText((current) => (parseDateText(current, kind) === value ? current : formatDateValue(value, kind)));
  }, [value, kind]);
  const lo = min === undefined || min === '' ? undefined : String(min);
  const hi = max === undefined || max === '' ? undefined : String(max);
  const error = dateFieldError(text, kind, lo, hi);
  const partial = error === 'partial';
  useEffect(() => {
    onInvalidChange?.(error !== null);
  }, [error, onInvalidChange]);
  // A half-typed, impossible or out-of-range date blocks the form's submit, which would otherwise send the last valid
  // value (or one the server refuses), and the browser says why on this field. When keepInvalidOnBlur is true, the
  // caller renders inline validation and blocks submit itself instead of using native browser tooltips.
  const message =
    keepInvalidOnBlur
      ? ''
      : error === 'partial'
        ? t(kind === 'day' ? 'invalidDate' : 'invalidMonth')
        : error === 'early'
          ? t('dateTooEarly', { min: formatDateValue(lo ?? '', kind) })
          : error === 'late'
            ? t('dateTooLate', { max: formatDateValue(hi ?? '', kind) })
            : '';
  useEffect(() => {
    field.current?.setCustomValidity(message);
  }, [message]);
  const locked = props.disabled || props.readOnly;

  return (
    // A block, as the native input was: a label's text sits above it, never beside it.
    <span className={cn('relative flex', className)}>
      <Input
        {...props}
        ref={field}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder={kind === 'day' ? t('datePlaceholder') : t('monthPlaceholder')}
        // Invalid when its own text is, or when the form's check says so (an error the form shows under it).
        aria-invalid={error !== null || invalid === true || invalid === 'true' || undefined}
        className={cn('w-full pr-11 tabular-nums md:pr-9', inputClassName)}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const next = typedValue(e.target.value, (s) => parseDateText(s, kind));
          if (next !== null) onChange(next);
        }}
        onBlur={() => {
          if (partial && !keepInvalidOnBlur) setText(formatDateValue(value, kind));
        }}
      />
      {/* The browser's picker, laid over the button so its popover opens there: never focused or read on its own. */}
      <input
        ref={picker}
        type={kind === 'day' ? 'date' : 'month'}
        tabIndex={-1}
        aria-hidden="true"
        // No form owns it (no element has this id): its min and max limit the picker, never a submit.
        form={NO_FORM}
        className="pointer-events-none absolute inset-y-0 right-0 w-11 opacity-0 md:w-9"
        value={value}
        {...(min !== undefined ? { min } : {})}
        {...(max !== undefined ? { max } : {})}
        onChange={(e) => onChange(e.target.value)}
      />
      {!locked && (
        <button
          type="button"
          className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-r-lg text-muted-foreground hover:text-foreground md:w-9"
          // Its name shares no word with a field's label, so a lookup by that label finds the field alone.
          aria-label={t('openCalendar')}
          onClick={() => {
            try {
              picker.current?.showPicker();
            } catch {
              // A browser without showPicker leaves the typed field, which always works.
            }
          }}
        >
          <CalendarIcon />
        </button>
      )}
    </span>
  );
}

// Whether a date field of the form (or of any block that is saved by a button outside a form) holds something half typed or out of range: a `noValidate` form does not stop on the field's own validity message, so its submit asks (#3649).
export function hasInvalidDate(form: ParentNode): boolean {
  return [...form.querySelectorAll('input')].some((input) => !input.disabled && input.validity.customError);
}

// A save by a button that is no form's submit: the block that holds its fields is marked `data-date-block`. Answers true, with the first bad field focused, when the block holds a half-typed
// or out-of-range date, so the click stops there instead of saving the last valid value (DESIGN.md 4.2, 5.5).
export function datesBlockSave(button: Element): boolean {
  const block = button.closest('[data-date-block]');
  if (!block || !hasInvalidDate(block)) return false;
  block.querySelector<HTMLElement>('input[aria-invalid="true"]')?.focus();
  return true;
}
