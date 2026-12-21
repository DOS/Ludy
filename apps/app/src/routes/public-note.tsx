// SPDX-License-Identifier: AGPL-3.0-only
// Public read-only shared Note view (/-/note/:token and /-/note#<token>, Wave 17A Slice 2, Refs #8344, Refs #8337).
// Zero internal workspace chrome, zero links to /$slug/*, POST-only token lookup, optional 2-step 6-digit email OTP,
// safe React Markdown rendering (zero raw HTML), print support, and noindex meta.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type NoteSharePublicView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { NotePublicRedactedEmbedCard } from '../components/notes/note-embed-cards.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { Markdown } from '../lib/markdown.tsx';
import { addNoindexMeta } from '../lib/minutes-link.ts';
import {
  loadPublicNoteShareView,
  noteShareTokenOfHash,
  requestPublicNoteShareOtp,
  subscribeToNoteShareHash,
  verifyPublicNoteShareOtp,
} from '../lib/note-share.ts';
import { usePrintInLight } from '../lib/print.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';

export type PublicNoteState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: NoteSharePublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export function PublicNoteView({
  state,
  token = '',
  onRetry,
  onOtpVerified,
}: {
  state: PublicNoteState;
  token?: string | undefined;
  onRetry?: (() => void) | undefined;
  onOtpVerified?: (() => void) | undefined;
}) {
  const t = useTranslations('publicNote');
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const view = state.kind === 'ok' ? state.view : null;
  const openView = view && !view.requiresEmailOtp ? view : null;

  const [otpStep, setOtpStep] = useState<'email' | 'code'>('email');
  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const [otpError, setOtpError] = useState<string | null>(null);

  useEffect(() => {
    setOtpStep('email');
    setOtpEmail('');
    setOtpCode('');
    setOtpNotice(null);
    setOtpError(null);
  }, [token]);

  const handleOtpRequest = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setOtpBusy(true);
    setOtpError(null);
    setOtpNotice(null);
    try {
      const res = await requestPublicNoteShareOtp(token, otpEmail);
      if (res.kind === 'sent') {
        setOtpStep('code');
        setOtpNotice(t('otpSent'));
      } else if (res.kind === 'rateLimited') {
        setOtpError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        setOtpError(t('invalid'));
      } else {
        setOtpError(publicErrorMessage(res, t('otpEmailInvalid')));
      }
    } catch (error) {
      setOtpError(publicErrorMessage(error, t('error')));
    } finally {
      setOtpBusy(false);
    }
  };

  const handleOtpVerify = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setOtpBusy(true);
    setOtpError(null);
    try {
      const res = await verifyPublicNoteShareOtp(token, otpEmail, otpCode);
      if (res.kind === 'verified') {
        setOtpNotice(null);
        setOtpError(null);
        onOtpVerified?.();
      } else if (res.kind === 'invalidCode') {
        setOtpError(t('otpInvalid'));
      } else if (res.kind === 'rateLimited') {
        setOtpError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        setOtpError(t('invalid'));
      } else {
        setOtpError(publicErrorMessage(res, t('otpInvalid')));
      }
    } catch (error) {
      setOtpError(publicErrorMessage(error, t('error')));
    } finally {
      setOtpBusy(false);
    }
  };

  const pageTitle = openView ? openView.title.trim() || t('untitled') : t('heading');

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-8 print:max-w-none print:p-0" data-testid="public-note-page">
      <ScreenTitle name={pageTitle} />

      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4 print:hidden">
        <div className="flex items-center gap-2.5">
          <Logo />
          {view && (
            <span className="text-xs font-medium text-muted-foreground" data-testid="public-note-org">
              {t('sharedBy', { org: view.org })}
            </span>
          )}
        </div>
        {openView && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9"
            onClick={() => window.print()}
            data-testid="public-note-print"
          >
            {t('print')}
          </Button>
        )}
      </header>

      {state.kind === 'loading' && <PageSkeleton />}

      {state.kind === 'invalid' && (
        <div
          className="space-y-1.5 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="public-note-invalid"
        >
          <h1 className="text-base font-semibold text-foreground">{t('invalidTitle')}</h1>
          <p>{t('invalid')}</p>
          <p className="text-foreground">{t('invalidNext')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="space-y-3" role="alert" data-testid="public-note-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3" role="alert" data-testid="public-note-error">
          <ErrorText>{t('error')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {view && view.requiresEmailOtp && (
        <Card data-testid="public-note-otp-gate">
          <CardHeader>
            <CardTitle className="text-lg">{t('otpTitle')}</CardTitle>
            <CardDescription>{t('otpDescription', { org: view.org })}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {otpStep === 'email' ? (
              <form className="space-y-3" onSubmit={(e) => void handleOtpRequest(e)} data-testid="public-note-otp-email-form">
                <div className="space-y-1.5">
                  <Label htmlFor="public-note-otp-email">{t('otpEmailLabel')}</Label>
                  <Input
                    id="public-note-otp-email"
                    type="email"
                    required
                    autoComplete="email"
                    value={otpEmail}
                    onChange={(e) => setOtpEmail(e.target.value)}
                    placeholder={t('otpEmailPlaceholder')}
                    className="min-h-11"
                    data-testid="public-note-otp-email-input"
                  />
                </div>
                {otpError && <ErrorText>{otpError}</ErrorText>}
                <Button
                  type="submit"
                  loading={otpBusy}
                  disabled={otpBusy || !otpEmail.trim()}
                  className="min-h-11"
                  data-testid="public-note-otp-request-btn"
                >
                  {t('otpSendButton')}
                </Button>
              </form>
            ) : (
              <form className="space-y-3" onSubmit={(e) => void handleOtpVerify(e)} data-testid="public-note-otp-code-form">
                {otpNotice && (
                  <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground" role="status">
                    {otpNotice}
                  </p>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="public-note-otp-code">{t('otpCodeLabel')}</Label>
                  <Input
                    id="public-note-otp-code"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                    autoComplete="one-time-code"
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                    className="min-h-11 font-mono tracking-widest"
                    data-testid="public-note-otp-code-input"
                  />
                </div>
                {otpError && <ErrorText>{otpError}</ErrorText>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    loading={otpBusy}
                    disabled={otpBusy || otpCode.length !== 6}
                    className="min-h-11"
                    data-testid="public-note-otp-verify-btn"
                  >
                    {t('otpVerifyButton')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={otpBusy}
                    onClick={() => {
                      setOtpStep('email');
                      setOtpCode('');
                      setOtpError(null);
                      setOtpNotice(null);
                    }}
                    className="min-h-11"
                    data-testid="public-note-otp-change-email"
                  >
                    {t('otpChangeEmail')}
                  </Button>
                </div>
              </form>
            )}
          </CardContent>
        </Card>
      )}

      {openView && (
        <article className="space-y-5" aria-labelledby="public-note-title" data-testid="public-note-content">
          <div className="space-y-2">
            <h1 id="public-note-title" className="break-words text-2xl font-semibold tracking-tight text-foreground">
              {openView.title.trim() || t('untitled')}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>{t('updatedOn', { date: formatDay(openView.updatedAt) })}</span>
              {openView.expiresAt && (
                <span>{t('expiresOn', { date: formatDay(openView.expiresAt) })}</span>
              )}
            </div>
            {openView.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1" data-testid="public-note-tags">
                {openView.tags.map((tag) => (
                  <Badge key={tag} variant="secondary">
                    #{tag}
                  </Badge>
                ))}
              </div>
            )}
            <p
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground print:hidden"
              data-testid="public-note-read-only"
            >
              {t('readOnlyBanner')}
            </p>
          </div>

          <section className="rounded-lg border border-border bg-card p-5 text-sm leading-relaxed text-foreground sm:p-6">
            {openView.body.trim() ? (
              <Markdown text={openView.body} renderEmbed={() => <NotePublicRedactedEmbedCard />} />
            ) : (
              <p className="text-muted-foreground">{t('emptyBody')}</p>
            )}
          </section>
        </article>
      )}
    </main>
  );
}

export function PublicNotePage({ token }: { token: string }) {
  usePrintInLight();
  useEffect(() => addNoindexMeta(document), []);
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ['public-note-share', token],
    queryFn: () => loadPublicNoteShareView(token),
    retry: false,
    staleTime: 0,
  });

  let state: PublicNoteState;
  if (query.isPending) {
    state = { kind: 'loading' };
  } else if (query.isError) {
    state = { kind: 'error' };
  } else if (query.data.kind === 'ok') {
    state = { kind: 'ok', view: query.data.view };
  } else if (query.data.kind === 'rateLimited') {
    state = { kind: 'rateLimited' };
  } else {
    state = { kind: 'invalid' };
  }

  return (
    <PublicNoteView
      state={state}
      token={token}
      onRetry={() => void query.refetch()}
      onOtpVerified={() => void qc.invalidateQueries({ queryKey: ['public-note-share', token] })}
    />
  );
}

function getNoteShareHashSnapshot(): string {
  return typeof window === 'undefined' ? '' : window.location.hash;
}

function getNoteShareHashServerSnapshot(): string {
  return '';
}

export function PublicNoteHashPage() {
  const hash = useSyncExternalStore(
    subscribeToNoteShareHash,
    getNoteShareHashSnapshot,
    getNoteShareHashServerSnapshot,
  );
  const token = noteShareTokenOfHash(hash) ?? '';
  return <PublicNotePage token={token} />;
}
