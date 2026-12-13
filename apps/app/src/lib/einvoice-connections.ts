// SPDX-License-Identifier: AGPL-3.0-only
// The e-invoice connection card in Settings (#2501, ADR-0044 point 2): what the screen works out from the API's answers. The server decides every rule; these only
// choose what to show.
import { classifyEInvoiceSeries, type EInvoiceConnection, type EInvoiceConnectionState, type EInvoiceSeries, type EInvoiceSeriesKind } from '@ludy/kernel-contract';

// A series symbol read in parts (Circular 91, Appendix I): C (coded by the tax authority) or K, a two-digit year, a type letter, then two characters the seller chose.
// A symbol of any other shape is shown as it is, with no reading.
export interface SymbolParts {
  coded: boolean;
  year: string;
  typeLetter: string;
}
export function decodeSymbol(symbol: string): SymbolParts | null {
  const match = /^([CK])([0-9]{2})([A-Z])[A-Z0-9]{2}$/.exec(symbol);
  return match ? { coded: match[1] === 'C', year: `20${match[2]}`, typeLetter: match[3] as string } : null;
}

export function seriesKindOf(symbolOrSeries: string | null | undefined): EInvoiceSeriesKind | null {
  if (!symbolOrSeries) return null;
  return classifyEInvoiceSeries(symbolOrSeries);
}

export const SERIES_KIND_VARIANTS = {
  standard_coded: 'secondary',
  non_coded: 'outline',
  cash_register: 'brand',
} as const satisfies Record<EInvoiceSeriesKind, 'secondary' | 'outline' | 'brand'>;

export function defaultCashRegisterSeries<T extends Pick<EInvoiceSeries, 'symbol' | 'isDefault'>>(series: readonly T[]): T | undefined {
  const cash = series.filter((s) => classifyEInvoiceSeries(s.symbol) === 'cash_register');
  return cash.find((s) => s.isDefault) ?? cash[0];
}

export function quickRetailPresetSeriesId(series: readonly Pick<EInvoiceSeries, 'id' | 'symbol' | 'isDefault'>[]): string {
  const cash = defaultCashRegisterSeries(series);
  if (cash) return cash.id;
  return (series.find((s) => s.isDefault) ?? series[0])?.id ?? '';
}

// The template numbers the rules name (1 VAT invoice, 2 sales invoice, 7 e-commerce); another number is shown as it is.
export const TEMPLATE_WORDS = { '1': 'tpl1', '2': 'tpl2', '7': 'tpl7' } as const;
export const templateWord = (templateNo: string): (typeof TEMPLATE_WORDS)[keyof typeof TEMPLATE_WORDS] | null => (Object.hasOwn(TEMPLATE_WORDS, templateNo) ? TEMPLATE_WORDS[templateNo as keyof typeof TEMPLATE_WORDS] : null);

// The words for a test state, as message keys.
export const STATE_KEYS = {
  works: 'states.works',
  wrong_credentials: 'states.wrong_credentials',
  api_not_enabled: 'states.api_not_enabled',
  ip_not_allowed: 'states.ip_not_allowed',
  unreachable: 'states.unreachable',
  signing_needs_person: 'states.signing_needs_person',
} as const satisfies Record<EInvoiceConnectionState, string>;

// Whether the e-invoice card draws: the deployment offers a provider to connect, or the org already has a connection (a viewer still reads it when the provider was
// turned off since). While the answers are not in, it does not.
export const einvoiceCardShown = (providers: readonly unknown[] | undefined, connections: readonly unknown[] | undefined): boolean => (providers?.length ?? 0) > 0 || (connections?.length ?? 0) > 0;

// The series a connection issues from: its entity's, under its provider.
export const seriesOf = (series: readonly EInvoiceSeries[], connection: Pick<EInvoiceConnection, 'legalEntityId' | 'provider'>): EInvoiceSeries[] =>
  series.filter((s) => s.legalEntityId === connection.legalEntityId && s.provider === connection.provider);

// A field the org types to connect is a secret unless its name says it is a plain identifier: the input hides what is typed.
export const fieldIsSecret = (name: string): boolean => !/^(user|username|account|email|login|appId|clientId|taxCode)$/i.test(name);

// Localized message keys for provider connectFields so camelCase keys never leak to SME users.
export const CONNECT_FIELD_KEYS = {
  clientId: 'connectFields.clientId',
  clientSecret: 'connectFields.clientSecret',
  taxCode: 'connectFields.taxCode',
  username: 'connectFields.username',
  user: 'connectFields.username',
  password: 'connectFields.password',
  appId: 'connectFields.appId',
  appKey: 'connectFields.appKey',
  appSecret: 'connectFields.appSecret',
  apiKey: 'connectFields.apiKey',
  apiSecret: 'connectFields.apiSecret',
  account: 'connectFields.account',
  email: 'connectFields.email',
  login: 'connectFields.login',
  partnerId: 'connectFields.partnerId',
  partnerKey: 'connectFields.partnerKey',
  serviceId: 'connectFields.serviceId',
  shopId: 'connectFields.shopId',
} as const;

export type ConnectFieldMessageKey = (typeof CONNECT_FIELD_KEYS)[keyof typeof CONNECT_FIELD_KEYS];

export function connectFieldKey(name: string): ConnectFieldMessageKey | null {
  return Object.hasOwn(CONNECT_FIELD_KEYS, name) ? CONNECT_FIELD_KEYS[name as keyof typeof CONNECT_FIELD_KEYS] : null;
}
