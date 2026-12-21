import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { IntlProvider, useTranslations } from 'use-intl';
import { formatDate, formatDateTime, formatFileSize, formatTime, formatDecimal, formatMoney, formatMonthYear, formatNumber, formatWeekdayShort } from '../lib/format.ts';
import { LOCALES, LOCALE_NAMES, type Locale } from './locale.ts';
import { brandName, subscribeBrand } from './brand.ts';
import { activeLocale, catalog, setActiveLocale, subscribeLocale } from './runtime.ts';

const LocaleContext = createContext<{ locale: Locale; setLocale: (locale: Locale) => void }>({
  locale: activeLocale(),
  setLocale: setActiveLocale,
});

// Dates and times show in the browser's time zone, as before i18n.
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

// The tree follows the active locale of runtime.ts: a choice made here, or in another tab (startLocaleSync), re-renders
// it. Translated text is never kept in state, so everything on screen switches with it (issue #215).
export function I18nProvider({ children }: { children: ReactNode }) {
  const locale = useSyncExternalStore(subscribeLocale, activeLocale, activeLocale);
  // The product name is set once at start (issue #1040); following it keeps the tree right if it is set later.
  const brand = useSyncExternalStore(subscribeBrand, brandName, brandName);
  const messages = useMemo(() => catalog(locale), [locale, brand]);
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

// The organization's book currency (tenant.base_currency, #11184). The org layout provides it once the org is loaded;
// outside an org, or before it loads, money is in VND as before. A Vietnam org is always VND, so its screens are unchanged.
const OrgCurrencyContext = createContext<string>('VND');
const CURRENCY_CODE = /^[A-Z]{3}$/;

export function OrgCurrencyProvider({ currency, children }: { currency: string | null | undefined; children: ReactNode }) {
  const code = currency?.trim().toUpperCase();
  return <OrgCurrencyContext.Provider value={code && CURRENCY_CODE.test(code) ? code : 'VND'}>{children}</OrgCurrencyContext.Provider>;
}

export function useOrgCurrency(): string {
  return useContext(OrgCurrencyContext);
}

// The formatting helpers bound to the active locale. Money without a currency is in the org's book currency.
export function useFormat() {
  const { locale } = useLocaleSetting();
  const bookCurrency = useOrgCurrency();
  return useMemo(
    () => ({
      money: (value: string | null | undefined, currency?: string) => formatMoney(value, locale, currency ?? bookCurrency),
      number: (value: number | bigint | string) => formatNumber(value, locale),
      // A plain decimal with up to `digits` decimals (a unit cost of stock).
      decimal: (value: string, digits: number) => formatDecimal(value, locale, digits),
      // AI budgets and run costs (6 decimals).
      aiAmount: (value: string) => formatDecimal(value, locale, 6),
      date: (value: string | null | undefined) => formatDate(value, locale),
      dateTime: (value: string | null | undefined) => formatDateTime(value, locale),
      time: (value: string | null | undefined) => formatTime(value, locale),
      // A file size ("2,0 MB" in Vietnamese).
      fileSize: (bytes: number) => formatFileSize(bytes, locale),
      monthYear: (value: string) => formatMonthYear(value, locale),
      weekdayShort: (value: string) => formatWeekdayShort(value, locale),
    }),
    [locale, bookCurrency],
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
