// SPDX-License-Identifier: AGPL-3.0-only
// Fast type declarations for `use-intl` mapped via apps/app/tsconfig.json `paths` (#11923).
//
// Why this exists: use-intl's built-in `NamespaceKeys<Messages, NestedKeyOf<Messages>>` first expands all 53k+ leaf
// and namespace paths into one union (`NestedKeyOf`), then runs recursive `NestedValueOf` over every path to filter
// out leaves. Combined with `Branded<Messages>`, that exceeds TypeScript's 5M instantiation limit (TS2589) as the
// catalog grows. Here we compute namespace keys and message keys in a single direct pass without `NestedValueOf`, and
// strip branded tokens (`{brand}`, `{brandSlug}`, coworker names) lazily per leaf key instead of eagerly across the
// whole catalog. Runtime resolution (Vite / Vitest) is unaffected and still imports `use-intl` directly.
import type { ReactNode } from 'react';
import type {
  Formats,
  ICUArgs,
  ICUTags,
  IntlConfig,
  MarkupTagsFunction,
  RichTagsFunction,
  TranslationValues,
} from 'use-intl/core';
import type { FillBranded } from './brand.ts';
import type { Locale as AppLocale } from './locale.ts';
import type { Messages as AppMessages } from './messages/vi.ts';

export type {
  AbstractIntlMessages,
  AppConfig,
  DateTimeFormatOptions,
  Formats,
  ICUArgs,
  ICUTags,
  IntlConfig,
  MarkupTagsFunction,
  MarkupTranslationValues,
  MessageKeys,
  NamespaceKeys,
  NestedKeyOf,
  NestedValueOf,
  NumberFormatOptions,
  RelativeTimeFormatOptions,
  RichTagsFunction,
  RichTranslationValues,
  Timezone,
  TranslationValues,
} from 'use-intl/core';
export {
  IntlError,
  IntlErrorCode,
  createFormatter,
  hasLocale,
  initializeConfig,
} from 'use-intl/core';
export {
  IntlProvider,
  useFormatter,
  useNow,
  useTimeZone,
} from 'use-intl/react';

export type Locale = AppLocale;
export type Messages = AppMessages;

type FastNamespaceKeys<T> = unknown extends T
  ? string
  : T extends Record<string, unknown>
    ? string extends keyof T
      ? string
      : {
          [K in keyof T & string]: T[K] extends string ? never : K | `${K}.${FastNamespaceKeys<T[K]>}`;
        }[keyof T & string]
    : never;

type FastMessageKeys<T> = unknown extends T
  ? string
  : T extends Record<string, unknown>
    ? string extends keyof T
      ? string
      : {
          [K in keyof T & string]: T[K] extends string ? K : `${K}.${FastMessageKeys<T[K]>}`;
        }[keyof T & string]
    : never;

type FastNestedValueOf<T, Path extends string> = Path extends `${infer Head}.${infer Tail}`
  ? Head extends keyof T
    ? FastNestedValueOf<T[Head], Tail>
    : never
  : Path extends keyof T
    ? T[Path]
    : never;

type NamespaceSubtree<T, Namespace extends string> = [Namespace] extends [never] ? T : FastNestedValueOf<T, Namespace>;

type FastNamespacedMessageKeys<
  TranslatorMessages extends Record<string, unknown>,
  Namespace extends FastNamespaceKeys<TranslatorMessages>,
> = FastMessageKeys<NamespaceSubtree<TranslatorMessages, Namespace>>;

type FastNamespacedValue<
  TranslatorMessages extends Record<string, unknown>,
  Namespace extends FastNamespaceKeys<TranslatorMessages>,
  TargetKey extends string,
> = FastNestedValueOf<NamespaceSubtree<TranslatorMessages, Namespace>, TargetKey>;

type EmptyRecord = Record<never, never>;
type HasBrace = `${string}{${string}`;
type HasAngle = `${string}<${string}`;
type Prettify<T> = { [K in keyof T]: T[K] } & {};
type OnlyOptional<T> = Partial<T> extends T ? true : false;

type BrandedLeaf<V> = V extends string ? (V extends HasBrace ? FillBranded<V> : V) : string;

type FastICUArgsWithTags<
  MessageString extends string,
  TagsFn extends RichTagsFunction | MarkupTagsFunction = never,
> = (MessageString extends HasBrace
  ? ICUArgs<
      MessageString,
      {
        ICUArgument: string;
        ICUNumberArgument: number | bigint;
        ICUDateArgument: Date;
      }
    >
  : EmptyRecord) &
  ([TagsFn] extends [never] ? EmptyRecord : MessageString extends HasAngle ? ICUTags<MessageString, TagsFn> : EmptyRecord);

type FastTranslateArgs<
  Value,
  TagsFn extends RichTagsFunction | MarkupTagsFunction = never,
> = [Value] extends [string]
  ? string extends Value
    ? [values?: Record<string, TranslationValues[string] | TagsFn>, formats?: Formats]
    : (Value extends string ? (key: FastICUArgsWithTags<BrandedLeaf<Value>, TagsFn>) => void : never) extends (
          key: infer Args,
        ) => void
      ? OnlyOptional<Args> extends true
        ? [values?: undefined, formats?: Formats]
        : [values: Prettify<Args>, formats?: Formats]
      : never
  : [values?: Record<string, TranslationValues[string] | TagsFn>, formats?: Formats];

export type _Translator<
  TranslatorMessages extends Record<string, unknown> = Record<string, unknown>,
  Namespace extends FastNamespaceKeys<TranslatorMessages> = never,
> = {
  <TargetKey extends FastNamespacedMessageKeys<TranslatorMessages, Namespace>>(
    key: TargetKey,
    ...args: FastTranslateArgs<FastNamespacedValue<TranslatorMessages, Namespace, TargetKey>>
  ): string;
  rich<TargetKey extends FastNamespacedMessageKeys<TranslatorMessages, Namespace>>(
    key: TargetKey,
    ...args: FastTranslateArgs<FastNamespacedValue<TranslatorMessages, Namespace, TargetKey>, RichTagsFunction>
  ): ReactNode;
  markup<TargetKey extends FastNamespacedMessageKeys<TranslatorMessages, Namespace>>(
    key: TargetKey,
    ...args: FastTranslateArgs<FastNamespacedValue<TranslatorMessages, Namespace, TargetKey>, MarkupTagsFunction>
  ): string;
  raw<TargetKey extends FastNamespacedMessageKeys<TranslatorMessages, Namespace>>(key: TargetKey): unknown;
  has<TargetKey extends FastNamespacedMessageKeys<TranslatorMessages, Namespace>>(key: TargetKey): boolean;
};

export function useLocale(): AppLocale;
export function useMessages(): AppMessages;

export function useTranslations<NestedKey extends FastNamespaceKeys<AppMessages> = never>(
  namespace?: NestedKey,
): _Translator<AppMessages, NestedKey>;

export function createTranslator<
  const TranslatorMessages extends Record<string, unknown>,
  const Namespace extends FastNamespaceKeys<TranslatorMessages> = never,
>(
  config: Omit<IntlConfig, 'messages'> & {
    messages?: TranslatorMessages;
    namespace?: Namespace;
  },
): _Translator<TranslatorMessages, Namespace>;
