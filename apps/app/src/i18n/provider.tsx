import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { IntlProvider, useTranslations } from 'use-intl';
import { formatDate, formatCompactDateTime, formatDateTime, formatFileSize, formatTime, formatDecimal, formatMoney, formatMonthYear, formatNumber, formatWeekdayShort } from '../lib/format.ts';
import { LOCALES, LOCALE_NAMES, type Locale } from './locale.ts';
import { brandName, subscribeBrand } from './brand.ts';
import { activeLocale, catalog, catalogVersion, setActiveLocale, subscribeCatalog, subscribeLocale } from './runtime.ts';

const LocaleContext = createContext<{ locale: Locale; setLocale: (locale: Locale) => void }>({
  locale: activeLocale(),
  setLocale: setActiveLocale,
});

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

export function normalizeOrgCurrency(currency: string | null | undefined): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

const OrgCurrencyContext = createContext<string>('VND');

export function OrgCurrencyProvider({ currency, children }: { currency?: string | null | undefined; children: ReactNode }) {
  const normalized = normalizeOrgCurrency(currency);
  return <OrgCurrencyContext.Provider value={normalized}>{children}</OrgCurrencyContext.Provider>;
}

export function useOrgCurrency(): string {
  return useContext(OrgCurrencyContext);
}

// Dates and times show in the browser's time zone, as before i18n.
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

// The tree follows the active locale of runtime.ts: a choice made here, or in another tab (startLocaleSync), re-renders
// it. Translated text is never kept in state, so everything on screen switches with it (issue #215).
export function I18nProvider({ children }: { children: ReactNode }) {
  const locale = useSyncExternalStore(subscribeLocale, activeLocale, activeLocale);
  // The product name is set once at start (issue #1040); following it keeps the tree right if it is set later.
  const brand = useSyncExternalStore(subscribeBrand, brandName, brandName);
  // Bumped whenever a lazy namespace chunk merges into the active locale catalog (#12172).
  const version = useSyncExternalStore(subscribeCatalog, catalogVersion, catalogVersion);
  const messages = useMemo(() => catalog(locale), [locale, brand, version]);
  const value = useMemo(() => ({ locale, setLocale: setActiveLocale }), [locale]);
  return (
    <LocaleContext.Provider value={value}>
      <IntlProvider locale={locale} messages={messages} timeZone={timeZone}>
        {children}
      </IntlProvider>
    </LocaleContext.Provider>
  );
}

export function useLocaleSetting() {
  return useContext(LocaleContext);
}

// The formatting helpers bound to the active locale and org book currency.
export function useFormat() {
  const { locale } = useLocaleSetting();
  const orgCurrency = useOrgCurrency();
  return useMemo(
    () => ({
      money: (value: string | null | undefined, currency?: string) => formatMoney(value, locale, currency ?? orgCurrency),
      number: (value: number | bigint | string) => formatNumber(value, locale),
      // A plain decimal with up to `digits` decimals (a unit cost of stock).
      decimal: (value: string, digits: number) => formatDecimal(value, locale, digits),
      // AI budgets and run costs (6 decimals).
      aiAmount: (value: string) => formatDecimal(value, locale, 6),
      date: (value: string | null | undefined) => formatDate(value, locale),
      dateTime: (value: string | null | undefined) => formatDateTime(value, locale),
      compactDateTime: (value: string | null | undefined) => formatCompactDateTime(value, locale),
      time: (value: string | null | undefined) => formatTime(value, locale),
      // A file size ("2,0 MB" in Vietnamese).
      fileSize: (bytes: number) => formatFileSize(bytes, locale),
      monthYear: (value: string) => formatMonthYear(value, locale),
      weekdayShort: (value: string) => formatWeekdayShort(value, locale),
    }),
    [locale, orgCurrency],
  );
}

export function LocaleSwitcher({ className }: { className?: string }) {
  const { locale, setLocale } = useLocaleSetting();
  const t = useTranslations('common');
  return (
    <SegmentedControl size="sm" value={locale} onValueChange={setLocale} aria-label={t('language')} className={className}>
      {LOCALES.map((l) => {
        const short = l.toUpperCase();
        const full = LOCALE_NAMES[l];
        return (
          <SegmentedControlItem key={l} value={l} aria-label={`${full} (${short})`} title={full}>
            {short}
          </SegmentedControlItem>
        );
      })}
    </SegmentedControl>
  );
}
