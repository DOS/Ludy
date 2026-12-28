// SPDX-License-Identifier: AGPL-3.0-only
// Public Customer Support Help Center SPA (/-/help/:orgSlug and /-/help/:orgSlug/:articleSlug, #13306).
// - Zero internal workspace chrome, zero links to /$slug/*, zero raw HTML sinks (renders via safe React <Markdown />).
// - Zero coworker chat drawers or separate coworker ask buttons (Vy is the single Q&A interface inside Ludy).
// - Responsive 1440px and 375px layouts with >= 44px touch targets on mobile and keyboard/focus accessibility.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HELP_CENTER_INQUIRY_EMAIL_MAX,
  HELP_CENTER_INQUIRY_MESSAGE_MAX,
  HELP_CENTER_INQUIRY_NAME_MAX,
  HELP_CENTER_INQUIRY_PHONE_MAX,
  HELP_CENTER_SEARCH_QUERY_MAX,
  vietnamToday,
  type HelpCenterPublicArticleResponse,
  type HelpCenterPublicList,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import {
  fetchPublicHelpArticle,
  fetchPublicHelpList,
  readStoredHelpVote,
  submitPublicHelpInquiry,
  submitPublicHelpVote,
  writeStoredHelpVote,
} from '../lib/help-center-public.ts';
import { Markdown } from '../lib/markdown.tsx';
import { addNoindexMeta } from '../lib/minutes-link.ts';

export type PublicHelpListViewState =
  | { kind: 'loading' }
  | { kind: 'ok'; data: HelpCenterPublicList }
  | { kind: 'notFound' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export type PublicHelpArticleViewState =
  | { kind: 'loading' }
  | { kind: 'ok'; data: HelpCenterPublicArticleResponse }
  | { kind: 'notFound' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

function PublicHelpHeader({
  orgName,
  orgSlug,
  embed = false,
}: {
  orgName?: string | undefined;
  orgSlug: string;
  embed?: boolean | undefined;
}) {
  const t = useTranslations('publicHelp');
  return (
    <header
      className={cn(
        'flex flex-wrap items-center justify-between gap-3 border-b border-border',
        embed ? 'pb-3' : 'pb-4',
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <Link
          to="/-/help/$orgSlug"
          params={{ orgSlug }}
          search={embed ? { embed: 1 } : {}}
          aria-label={orgName ?? t('pageTitle')}
          className="inline-flex min-h-11 items-center gap-2.5 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {!embed && <Logo />}
          {orgName && (
            <span className="truncate text-sm font-semibold text-foreground" data-testid="public-help-org-name">
              {orgName}
            </span>
          )}
        </Link>
      </div>
      <span className="text-xs text-muted-foreground">{t('pageTitle')}</span>
    </header>
  );
}

function PublicHelpInquirySection({ orgSlug, embed = false }: { orgSlug: string; embed?: boolean | undefined }) {
  const t = useTranslations('publicHelp');
  const [open, setOpen] = useState(embed);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [message, setMessage] = useState('');
  const [website, setWebsite] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const cleanName = name.trim();
    const cleanEmail = email.trim();
    const cleanPhone = phone.trim();
    const cleanMsg = message.trim();
    if (!cleanName || !cleanMsg) {
      setError(t('inquiryValidationRequired'));
      return;
    }
    if (!cleanEmail && !cleanPhone) {
      setError(t('inquiryValidationContact'));
      return;
    }
    if (!consent) {
      setError(t('inquiryValidationConsent'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await submitPublicHelpInquiry(orgSlug, {
        name: cleanName,
        ...(cleanEmail ? { email: cleanEmail } : {}),
        ...(cleanPhone ? { phone: cleanPhone } : {}),
        message: cleanMsg,
        consent: true,
        ...(website ? { website } : {}),
      });
      if (res.kind === 'ok') {
        setSent(true);
        setName('');
        setEmail('');
        setPhone('');
        setMessage('');
        setWebsite('');
        setConsent(false);
      } else if (res.kind === 'validation') {
        setError(res.message || t('inquiryError'));
      } else if (res.kind === 'rateLimited') {
        setError(res.message || t('rateLimited'));
      } else {
        setError(t('inquiryError'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="space-y-3 rounded-xl border border-border bg-card p-4 sm:p-5"
      aria-label={t('inquiryHeading')}
      data-testid="public-help-inquiry-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-foreground">{t('inquiryHeading')}</h2>
          <p className="text-xs text-muted-foreground">{t('inquirySubtitle')}</p>
        </div>
        {!open && !sent && (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => setOpen(true)}
            data-testid="public-help-inquiry-open"
          >
            {t('inquiryOpenButton')}
          </Button>
        )}
      </div>

      {sent ? (
        <div
          role="status"
          className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm text-foreground"
          data-testid="public-help-inquiry-sent"
        >
          <p className="font-medium">{t('inquirySentTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('inquirySentBody')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => {
              setSent(false);
              setOpen(true);
            }}
          >
            {t('inquirySendAnother')}
          </Button>
        </div>
      ) : open ? (
        <form className="space-y-3" onSubmit={(e) => void handleSubmit(e)} data-testid="public-help-inquiry-form">
          <div className="sr-only" aria-hidden="true">
            <label htmlFor={`hc-website-${orgSlug}`}>Website</label>
            <input
              id={`hc-website-${orgSlug}`}
              name="website"
              type="text"
              tabIndex={-1}
              autoComplete="off"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`hc-inq-name-${orgSlug}`}>{t('inquiryNameLabel')}</Label>
            <Input
              id={`hc-inq-name-${orgSlug}`}
              required
              maxLength={HELP_CENTER_INQUIRY_NAME_MAX}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('inquiryNamePlaceholder')}
              className="min-h-11"
              data-testid="public-help-inquiry-name"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`hc-inq-email-${orgSlug}`}>{t('inquiryEmailLabel')}</Label>
              <Input
                id={`hc-inq-email-${orgSlug}`}
                type="email"
                maxLength={HELP_CENTER_INQUIRY_EMAIL_MAX}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t('inquiryEmailPlaceholder')}
                className="min-h-11"
                data-testid="public-help-inquiry-email"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`hc-inq-phone-${orgSlug}`}>{t('inquiryPhoneLabel')}</Label>
              <Input
                id={`hc-inq-phone-${orgSlug}`}
                type="tel"
                maxLength={HELP_CENTER_INQUIRY_PHONE_MAX}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder={t('inquiryPhonePlaceholder')}
                className="min-h-11"
                data-testid="public-help-inquiry-phone"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`hc-inq-msg-${orgSlug}`}>{t('inquiryMessageLabel')}</Label>
            <Textarea
              id={`hc-inq-msg-${orgSlug}`}
              required
              rows={3}
              maxLength={HELP_CENTER_INQUIRY_MESSAGE_MAX}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder={t('inquiryMessagePlaceholder')}
              data-testid="public-help-inquiry-message"
            />
          </div>
          <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs text-muted-foreground">
            <Checkbox
              checked={consent}
              onCheckedChange={(checked) => setConsent(checked === true)}
              className="mt-0.5"
              data-testid="public-help-inquiry-consent"
            />
            <span className="leading-5">{t('inquiryConsentLabel')}</span>
          </label>
          {error && <ErrorText>{error}</ErrorText>}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              className="min-h-11"
              loading={busy}
              disabled={busy}
              data-testid="public-help-inquiry-submit"
            >
              {t('inquirySubmitButton')}
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function PublicHelpFooter({
  orgSlug,
  supportEmail,
  bookingEventTypeSlug,
  embed = false,
}: {
  orgSlug: string;
  supportEmail?: string | null | undefined;
  bookingEventTypeSlug?: string | null | undefined;
  embed?: boolean | undefined;
}) {
  const t = useTranslations('publicHelp');
  return (
    <footer className={cn('space-y-4 border-t border-border text-xs text-muted-foreground', embed ? 'pt-4' : 'pt-6')}>
      {(supportEmail || bookingEventTypeSlug) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-4 py-3">
          <span className="text-sm font-medium text-foreground">{t('contactHeading')}</span>
          <div className="flex flex-wrap items-center gap-4">
            {supportEmail && (
              <a
                href={`mailto:${supportEmail}`}
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="public-help-support-email"
              >
                {t('contactEmail', { email: supportEmail })}
              </a>
            )}
            {bookingEventTypeSlug && (
              <Link
                to="/-/b/$org/$type"
                params={{ org: orgSlug, type: bookingEventTypeSlug }}
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="public-help-booking-link"
              >
                {t('contactBooking')}
              </Link>
            )}
          </div>
        </div>
      )}
      <p className="text-center">{t('poweredBy')}</p>
    </footer>
  );
}

export function PublicHelpCenterView({
  orgSlug,
  state,
  searchInput,
  activeQuery,
  selectedCollection,
  onSearchInputChange,
  onClearSearch,
  onSelectCollection,
  onRetry,
  embed = false,
}: {
  orgSlug: string;
  state: PublicHelpListViewState;
  searchInput: string;
  activeQuery: string;
  selectedCollection: string | null;
  onSearchInputChange: (next: string) => void;
  onClearSearch: () => void;
  onSelectCollection: (slug: string | null) => void;
  onRetry?: (() => void) | undefined;
  embed?: boolean | undefined;
}) {
  const t = useTranslations('publicHelp');
  const data = state.kind === 'ok' ? state.data : null;

  const filteredArticles = useMemo(() => {
    if (!data) return [];
    if (!selectedCollection) return data.articles;
    return data.articles.filter((a) => a.collectionSlug === selectedCollection);
  }, [data, selectedCollection]);

  const pageTitle = data ? `${data.portal.title} · ${data.portal.orgName}` : t('pageTitle');

  return (
    <main
      className={cn(
        'mx-auto',
        embed ? 'max-w-2xl space-y-4 px-3 py-4' : 'max-w-4xl space-y-6 px-4 py-8',
      )}
      data-embed={embed ? '1' : undefined}
      data-testid="public-help-center-page"
    >
      <ScreenTitle name={pageTitle} />
      <PublicHelpHeader orgSlug={orgSlug} orgName={data?.portal.orgName} embed={embed} />

      {state.kind === 'loading' && <PageSkeleton />}

      {state.kind === 'notFound' && (
        <div
          className="space-y-1.5 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="public-help-not-found"
        >
          <h1 className="text-base font-semibold text-foreground">{t('notFoundTitle')}</h1>
          <p>{t('notFoundBody')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="space-y-3" role="alert" data-testid="public-help-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3" role="alert" data-testid="public-help-error">
          <ErrorText>{t('loadError')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {data && (
        <>
          <section className="space-y-4 rounded-xl border border-border bg-card p-6">
            <div className="space-y-1.5">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground" data-testid="public-help-title">
                {data.portal.title}
              </h1>
              {data.portal.subtitle && (
                <p className="text-sm text-muted-foreground" data-testid="public-help-subtitle">
                  {data.portal.subtitle}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="search"
                aria-label={t('searchLabel')}
                placeholder={t('searchPlaceholder')}
                maxLength={HELP_CENTER_SEARCH_QUERY_MAX}
                value={searchInput}
                onChange={(e) => onSearchInputChange(e.target.value)}
                className="min-h-11 flex-1"
                data-testid="public-help-search-input"
              />
              {searchInput.trim() !== '' && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={onClearSearch}
                  data-testid="public-help-search-clear"
                >
                  {t('clearSearch')}
                </Button>
              )}
            </div>
          </section>

          {data.collections.length > 0 && (
            <nav aria-label={t('allTopics')} className="flex flex-wrap gap-2" data-testid="public-help-collections">
              <button
                type="button"
                aria-pressed={selectedCollection === null}
                onClick={() => onSelectCollection(null)}
                className={cn(
                  'inline-flex min-h-11 items-center rounded-full border px-3.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9',
                  selectedCollection === null
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-card text-foreground hover:bg-muted/60',
                )}
                data-testid="public-help-topic-all"
              >
                {t('allTopics')}
              </button>
              {data.collections.map((col) => (
                <button
                  key={col.slug}
                  type="button"
                  aria-pressed={selectedCollection === col.slug}
                  onClick={() => onSelectCollection(col.slug)}
                  className={cn(
                    'inline-flex min-h-11 items-center rounded-full border px-3.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9',
                    selectedCollection === col.slug
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-card text-foreground hover:bg-muted/60',
                  )}
                  data-testid={`public-help-topic-${col.slug}`}
                >
                  {col.title}
                </button>
              ))}
            </nav>
          )}

          {filteredArticles.length === 0 ? (
            <Card className="p-6 text-center text-sm text-muted-foreground" data-testid="public-help-empty">
              <p>{activeQuery ? t('emptySearch', { query: activeQuery }) : t('emptyArticles')}</p>
              {activeQuery && (
                <div className="mt-4">
                  <Button type="button" variant="outline" className="min-h-11" onClick={onClearSearch}>
                    {t('clearSearch')}
                  </Button>
                </div>
              )}
            </Card>
          ) : (
            <section className="space-y-3" aria-label={t('articleCount', { count: String(filteredArticles.length) })}>
              <p className="text-xs font-medium text-muted-foreground">
                {t('articleCount', { count: String(filteredArticles.length) })}
              </p>
              <ul className={cn('grid grid-cols-1 gap-3', !embed && 'md:grid-cols-2')} data-testid="public-help-article-list">
                {filteredArticles.map((article) => (
                  <li key={article.slug}>
                    <Link
                      to="/-/help/$orgSlug/$articleSlug"
                      params={{ orgSlug: data.portal.orgSlug, articleSlug: article.slug }}
                      search={embed ? { embed: 1 } : {}}
                      className="flex h-full flex-col justify-between gap-2 rounded-xl border border-border bg-card p-4 transition-colors hover:border-primary/40 hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid={`public-help-article-card-${article.slug}`}
                    >
                      <div className="space-y-1.5">
                        {article.collectionTitle && (
                          <Badge variant="secondary" className="text-xs">
                            {article.collectionTitle}
                          </Badge>
                        )}
                        <h2 className="text-base font-semibold text-foreground">{article.title}</h2>
                        {article.summary && (
                          <p className="line-clamp-3 text-sm text-muted-foreground">{article.summary}</p>
                        )}
                      </div>
                      {article.helpfulYes > 0 && (
                        <span className="text-xs text-muted-foreground">
                          {t('helpfulCounts', { yes: String(article.helpfulYes) })}
                        </span>
                      )}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <PublicHelpInquirySection orgSlug={data.portal.orgSlug} embed={embed} />

          <PublicHelpFooter
            orgSlug={data.portal.orgSlug}
            supportEmail={data.portal.supportEmail}
            bookingEventTypeSlug={data.portal.bookingEventTypeSlug}
            embed={embed}
          />
        </>
      )}
    </main>
  );
}

export function PublicHelpArticleView({
  orgSlug,
  state,
  votedChoice,
  voteBusy,
  voteError,
  helpfulYesOverride,
  onVote,
  onRetry,
  embed = false,
}: {
  orgSlug: string;
  state: PublicHelpArticleViewState;
  votedChoice: 'yes' | 'no' | null;
  voteBusy: boolean;
  voteError: string | null;
  helpfulYesOverride: number | null;
  onVote: (helpful: boolean) => void;
  onRetry?: (() => void) | undefined;
  embed?: boolean | undefined;
}) {
  const t = useTranslations('publicHelp');
  const f = useFormat();
  const data = state.kind === 'ok' ? state.data : null;
  const pageTitle = data ? `${data.article.title} · ${data.portal.title}` : t('pageTitle');
  const displayedHelpfulYes = helpfulYesOverride ?? data?.article.helpfulYes ?? 0;

  return (
    <main
      className={cn(
        'mx-auto',
        embed ? 'max-w-2xl space-y-4 px-3 py-4' : 'max-w-3xl space-y-6 px-4 py-8',
      )}
      data-embed={embed ? '1' : undefined}
      data-testid="public-help-article-page"
    >
      <ScreenTitle name={pageTitle} />
      <PublicHelpHeader orgSlug={orgSlug} orgName={data?.portal.orgName} embed={embed} />

      <div>
        <Link
          to="/-/help/$orgSlug"
          params={{ orgSlug }}
          search={embed ? { embed: 1 } : {}}
          className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="public-help-back-link"
        >
          ← {t('backToList')}
        </Link>
      </div>

      {state.kind === 'loading' && <PageSkeleton />}

      {state.kind === 'notFound' && (
        <div
          className="space-y-1.5 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="public-help-article-not-found"
        >
          <h1 className="text-base font-semibold text-foreground">{t('notFoundTitle')}</h1>
          <p>{t('notFoundBody')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="space-y-3" role="alert" data-testid="public-help-article-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3" role="alert" data-testid="public-help-article-error">
          <ErrorText>{t('loadError')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {data && (
        <>
          <article className="space-y-5 rounded-xl border border-border bg-card p-6">
            <div className="space-y-2 border-b border-border pb-4">
              {data.article.collectionTitle && <Badge variant="secondary">{data.article.collectionTitle}</Badge>}
              <h1 className="text-2xl font-semibold tracking-tight text-foreground" data-testid="public-help-article-title">
                {data.article.title}
              </h1>
              {data.article.summary && (
                <p className="text-sm text-muted-foreground">{data.article.summary}</p>
              )}
              <p className="text-xs text-muted-foreground">
                {t('updatedAt', { date: f.date(vietnamToday(new Date(data.article.updatedAt))) })}
              </p>
            </div>

            <div data-testid="public-help-article-body">
              <Markdown text={data.article.bodyMd} />
            </div>
          </article>

          <Card data-testid="public-help-vote-card">
            <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-foreground">{t('helpfulQuestion')}</p>
                {displayedHelpfulYes > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t('helpfulCounts', { yes: String(displayedHelpfulYes) })}
                  </p>
                )}
              </div>
              {votedChoice ? (
                <p role="status" className="text-sm font-medium text-primary" data-testid="public-help-vote-thanks">
                  {t('helpfulThanks')}
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={voteBusy}
                    loading={voteBusy}
                    onClick={() => onVote(true)}
                    data-testid="public-help-vote-yes"
                  >
                    {t('helpfulYes')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={voteBusy}
                    onClick={() => onVote(false)}
                    data-testid="public-help-vote-no"
                  >
                    {t('helpfulNo')}
                  </Button>
                </div>
              )}
              {voteError && (
                <div className="w-full">
                  <ErrorText>{voteError}</ErrorText>
                </div>
              )}
            </CardContent>
          </Card>

          {data.related.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">{t('relatedHeading')}</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2" data-testid="public-help-related">
                  {data.related.map((rel) => (
                    <li key={rel.slug}>
                      <Link
                        to="/-/help/$orgSlug/$articleSlug"
                        params={{ orgSlug: data.portal.orgSlug, articleSlug: rel.slug }}
                        search={embed ? { embed: 1 } : {}}
                        className="block min-h-11 rounded-lg border border-border/70 px-3.5 py-2.5 transition-colors hover:border-primary/40 hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <p className="text-sm font-medium text-foreground">{rel.title}</p>
                        {rel.summary && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{rel.summary}</p>}
                      </Link>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          <PublicHelpInquirySection orgSlug={data.portal.orgSlug} embed={false} />

          <PublicHelpFooter
            orgSlug={data.portal.orgSlug}
            supportEmail={data.portal.supportEmail}
            bookingEventTypeSlug={data.portal.bookingEventTypeSlug}
            embed={embed}
          />
        </>
      )}
    </main>
  );
}

export function PublicHelpCenterPage({ orgSlug, embed = false }: { orgSlug: string; embed?: boolean | undefined }) {
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedCollection, setSelectedCollection] = useState<string | null>(null);

  useEffect(() => addNoindexMeta(document), []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    setSelectedCollection(null);
  }, [orgSlug]);

  const query = useQuery({
    queryKey: ['public-help-center', 'list', orgSlug, debouncedQuery],
    queryFn: ({ signal }) => fetchPublicHelpList(orgSlug, debouncedQuery || undefined, fetch, signal),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey?.[2] === orgSlug ? previousData : undefined,
    retry: false,
    staleTime: 30_000,
  });

  const state: PublicHelpListViewState = query.isPending
    ? { kind: 'loading' }
    : query.data
      ? query.data
      : { kind: 'error' };

  return (
    <PublicHelpCenterView
      orgSlug={orgSlug}
      state={state}
      searchInput={searchInput}
      activeQuery={debouncedQuery}
      selectedCollection={selectedCollection}
      onSearchInputChange={setSearchInput}
      onClearSearch={() => {
        setSearchInput('');
        setDebouncedQuery('');
      }}
      onSelectCollection={setSelectedCollection}
      onRetry={() => void query.refetch()}
      embed={embed}
    />
  );
}

export function PublicHelpArticlePage({
  orgSlug,
  articleSlug,
  embed = false,
}: {
  orgSlug: string;
  articleSlug: string;
  embed?: boolean | undefined;
}) {
  const t = useTranslations('publicHelp');
  const articleKey = `${orgSlug}/${articleSlug}`;
  const activeKeyRef = useRef(articleKey);
  activeKeyRef.current = articleKey;

  const [votedChoice, setVotedChoice] = useState<'yes' | 'no' | null>(() => readStoredHelpVote(orgSlug, articleSlug));
  const [voteBusy, setVoteBusy] = useState(false);
  const [voteError, setVoteError] = useState<string | null>(null);
  const [helpfulYesOverride, setHelpfulYesOverride] = useState<number | null>(null);

  useEffect(() => addNoindexMeta(document), []);

  useEffect(() => {
    setVotedChoice(readStoredHelpVote(orgSlug, articleSlug));
    setVoteBusy(false);
    setVoteError(null);
    setHelpfulYesOverride(null);
  }, [orgSlug, articleSlug]);

  const query = useQuery({
    queryKey: ['public-help-center', 'article', orgSlug, articleSlug],
    queryFn: ({ signal }) => fetchPublicHelpArticle(orgSlug, articleSlug, fetch, signal),
    retry: false,
    staleTime: 30_000,
  });

  const state: PublicHelpArticleViewState = query.isPending
    ? { kind: 'loading' }
    : query.data
      ? query.data
      : { kind: 'error' };

  const handleVote = async (helpful: boolean) => {
    if (voteBusy || votedChoice) return;
    const targetOrg = orgSlug;
    const targetArticle = articleSlug;
    const targetKey = `${targetOrg}/${targetArticle}`;
    setVoteBusy(true);
    setVoteError(null);
    try {
      const res = await submitPublicHelpVote(targetOrg, targetArticle, helpful);
      if (res.kind === 'ok') {
        const choice = helpful ? 'yes' : 'no';
        writeStoredHelpVote(targetOrg, targetArticle, choice);
        if (activeKeyRef.current === targetKey) {
          setVotedChoice(choice);
          if (res.data.helpfulYes !== null) setHelpfulYesOverride(res.data.helpfulYes);
        }
      } else if (activeKeyRef.current === targetKey) {
        setVoteError(res.kind === 'rateLimited' ? t('rateLimited') : t('helpfulError'));
      }
    } finally {
      if (activeKeyRef.current === targetKey) setVoteBusy(false);
    }
  };

  return (
    <PublicHelpArticleView
      orgSlug={orgSlug}
      state={state}
      votedChoice={votedChoice}
      voteBusy={voteBusy}
      voteError={voteError}
      helpfulYesOverride={helpfulYesOverride}
      onVote={(helpful) => void handleVote(helpful)}
      onRetry={() => void query.refetch()}
      embed={embed}
    />
  );
}
