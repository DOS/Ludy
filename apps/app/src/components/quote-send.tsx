// SPDX-License-Identifier: AGPL-3.0-only
// Sending a quote (#2694, docs/plan/crm-quotes.md Q2): the panel that sends a saved draft by a link the person copies or by an email the system queues, the links of a
// sent quote with how often each was opened, the org's quote defaults and letterhead, and the button of the conversation panel that puts a link into the reply box. Every
// send is a person's click; nothing leaves by itself. The core works with AI off: no model is involved.
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { QUOTE_BANK_NOTE_MAX, QUOTE_PHONE_MAX, QUOTE_TEXT_MAX, QUOTE_VALID_DAYS_MAX, QUOTE_VALID_DAYS_MIN, zQuoteDiscountThreshold, type Quote, type QuoteLinkCreated, type QuoteSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { HygieneRiskBanner, isCrmAiEnabled, readPartyHygieneResult } from './crm-hygiene-badge.tsx';
import { QuoteLogoField } from './quote-logo.tsx';
import { ErrorText, Field, isEmailAddress } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { canNativeShare, shareOrCopy } from '../lib/web-share.ts';

function ShareIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.59 13.51 6.83 3.98" />
      <path d="m15.41 6.51-6.82 3.98" />
    </svg>
  );
}

export const refreshQuoteQueries = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
};

// The address a link opens at on this deployment, and the words a person sends with it in the chat.
export const quoteUrl = (link: Pick<QuoteLinkCreated, 'path'>): string => `${window.location.origin}${link.path}`;
export const quoteLabel = (q: Pick<Quote | QuoteSummary, 'number' | 'revision'>): string => (q.number ? (q.revision > 1 ? `${q.number}-R${q.revision}` : q.number) : '');

// A link just made: shown once with a copy button and the message to paste into the chat.
export function NewLink({ quote, link }: { quote: Quote; link: QuoteLinkCreated }) {
  const t = useTranslations('quotes.send');
  const f = useFormat();
  const [copied, setCopied] = useState<'link' | 'message' | null>(null);
  const [shareState, setShareState] = useState<'idle' | 'shared' | 'copied' | 'failed'>('idle');
  const [sharing, setSharing] = useState(false);
  const mountedRef = useRef(true);
  const sharingRef = useRef(false);
  const shareSeqRef = useRef(0);
  const label = quoteLabel(quote);
  const url = quoteUrl(link);
  const formattedTotal = f.money(quote.total, quote.currency ?? 'VND');
  const formattedValidUntil = f.date(quote.validUntil);
  const message = t('message', { number: label, total: formattedTotal, date: formattedValidUntil, url });
  const shareText = t('shareMessage', { number: label, total: formattedTotal, date: formattedValidUntil });
  const sharePayload = {
    title: label ? t('shareTitle', { number: label }) : t('linkLabel'),
    text: shareText,
    url,
  };
  const showNativeShare = canNativeShare(sharePayload);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      shareSeqRef.current += 1;
      sharingRef.current = false;
    };
  }, []);

  useEffect(() => {
    shareSeqRef.current += 1;
    sharingRef.current = false;
    setCopied(null);
    setShareState('idle');
    setSharing(false);
  }, [url]);

  const copy = async (what: 'link' | 'message') => {
    try {
      await navigator.clipboard.writeText(what === 'link' ? url : message);
      if (!mountedRef.current) return;
      setCopied(what);
      setShareState('idle');
    } catch {
      if (!mountedRef.current) return;
      setCopied(null);
      setShareState('idle');
    }
  };

  const handleNativeShare = async () => {
    if (sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    const seq = ++shareSeqRef.current;
    try {
      const result = await shareOrCopy(sharePayload).catch(() => ({ ok: false as const, outcome: 'failed' as const }));
      if (!mountedRef.current || shareSeqRef.current !== seq) return;
      if (result.outcome === 'shared') {
        setCopied(null);
        setShareState('shared');
        toast(t('shared'));
      } else if (result.outcome === 'copied') {
        setCopied('link');
        setShareState('copied');
        toast(t('copied'));
      } else if (result.outcome === 'cancelled') {
        setShareState('idle');
      } else {
        setShareState('failed');
        toast(t('shareFailed'), 'error');
      }
    } finally {
      if (shareSeqRef.current === seq) {
        sharingRef.current = false;
        if (mountedRef.current) {
          setSharing(false);
        }
      }
    }
  };

  const shareStatusText =
    shareState === 'shared'
      ? t('shared')
      : shareState === 'copied'
        ? t('copied')
        : shareState === 'failed'
          ? t('shareFailed')
          : '';

  return (
    <div className="space-y-2.5 rounded-lg border border-border bg-muted/40 p-3.5 text-sm" role="status" data-testid="quote-new-link">
      <div className="space-y-0.5">
        <p className="font-medium text-foreground">{t('linkMade')}</p>
        <p className="text-xs text-muted-foreground">{t('linkOnce')}</p>
      </div>
      <Input readOnly aria-label={t('linkLabel')} value={url} onFocus={(e) => e.currentTarget.select()} />
      <Textarea readOnly rows={3} aria-label={t('messageLabel')} value={message} onFocus={(e) => e.currentTarget.select()} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" className={PHONE_TARGET} onClick={() => void copy('message')}>
          {copied === 'message' ? t('copied') : t('copyMessage')}
        </Button>
        <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => void copy('link')}>
          {copied === 'link' ? t('copied') : t('copyLink')}
        </Button>
        {showNativeShare && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            aria-busy={sharing}
            aria-label={label ? t('shareAriaLabel', { number: label }) : t('shareLinkAriaLabel')}
            onClick={() => void handleNativeShare()}
            data-testid="quote-new-link-native-share"
          >
            <ShareIcon />
            {t('share')}
          </Button>
        )}
        {shareStatusText && (
          <span
            className={`text-xs ${shareState === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}
            data-testid="quote-new-link-share-status"
          >
            {shareStatusText}
          </span>
        )}
      </div>
    </div>
  );
}

// The send controls of a saved draft: by link (the person then copies it) or by email (queued with the link). Not offered while there are unsaved changes, since a
// send is of what was saved.
// `canManage`: an owner or an admin, who sends any discount and approves a member's (#11936).
export function QuoteSendPanel({ quote, dirty, canManage = false, onSent }: { quote: Quote; dirty: boolean; canManage?: boolean; onSent: (sent: { quote: Quote; link: QuoteLinkCreated | null; mailed: string | null }) => void }) {
  const t = useTranslations('quotes.send');
  const [via, setVia] = useState<'link' | 'email'>('link');
  const [to, setTo] = useState('');
  const hasPartyId = typeof quote.partyId === 'string' && quote.partyId.length > 0;
  const trimmedTo = to.trim();
  const validCustomTo = via === 'email' && trimmedTo.length > 0 && isEmailAddress(trimmedTo) && trimmedTo.includes('.');
  const debouncedTo = useDebounced(validCustomTo ? trimmedTo : '', 350);
  const customEmailReady = via === 'email' && (trimmedTo === '' || (validCustomTo && debouncedTo === trimmedTo));
  const hygiene = useQuery({
    ...orpc.crm.contacts.hygiene.queryOptions({
      input: {
        partyId: hasPartyId ? quote.partyId : '00000000-0000-0000-0000-000000000000',
        ...(via === 'email' && debouncedTo ? { email: debouncedTo } : {}),
        checkMx: customEmailReady,
      },
    }),
    enabled: hasPartyId,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const hygieneData = readPartyHygieneResult(hygiene.data);
  const send = useMutation({
    mutationFn: async () => {
      const sent = await client.crm.quotes.send({ quoteId: quote.id, version: quote.version, via, ...(via === 'email' && to.trim() ? { to: to.trim() } : {}) });
      // By link the person needs the link next: made in the same click, shown once.
      const link = via === 'link' ? await client.crm.quotes.createLink({ quoteId: quote.id }) : null;
      return { quote: sent.quote, link, mailed: sent.mail === 'queued' ? (to.trim() || sent.quote.buyer?.email || '') : null };
    },
    onSuccess: (done) => {
      refreshQuoteQueries();
      onSent(done);
    },
    onError: refreshQuoteQueries,
  });
  // This panel sits inside the editor's <form> and has no form of its own: a nested form's submit bubbles up and would run the editor's save with the same version as
  // the send (#2825). So the button is a plain button, and Enter in the address box sends instead of submitting the editor.
  // A member's quote above the org's discount threshold waits for an owner or an admin; the server refuses the send too.
  const waitsForApproval = !canManage && quote.discountApproval != null && quote.discountApproval.state !== 'approved';
  const sendNow = () => {
    if (!dirty && !waitsForApproval && !send.isPending) send.mutate();
  };
  return (
    <div role="group" className="space-y-3 rounded-lg border border-border bg-card p-3.5" aria-label={t('title')} data-testid="quote-send">
      <div className="space-y-0.5">
        <h4 className="text-sm font-semibold text-foreground">{t('title')}</h4>
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </div>
      <Field label={t('via')}>
        {(c) => (
          <NativeSelect {...c} className="w-full" value={via} onChange={(e) => setVia(e.target.value as 'link' | 'email')}>
            <option value="link">{t('viaLink')}</option>
            <option value="email">{t('viaEmail')}</option>
          </NativeSelect>
        )}
      </Field>
      {via === 'email' && (
        <Field label={t('to')} hint={t('toHint')}>
          {(c) => (
            <Input
              {...c}
              type="email"
              autoComplete="off"
              maxLength={254}
              value={to}
              onChange={(e) => setTo(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                e.preventDefault();
                sendNow();
              }}
            />
          )}
        </Field>
      )}
      {hygieneData && hasPartyId && (
        <HygieneRiskBanner
          emailRisk={hygieneData.emailRisk}
          mstRisk={hygieneData.mstRisk}
          mxStatus={hygieneData.mxStatus}
          checkedEmail={hygieneData.checkedEmail}
          partyId={quote.partyId}
          dealId={quote.dealId ?? null}
          canEdit={false}
          aiEnabled={isCrmAiEnabled()}
          compact
        />
      )}
      <QuoteDiscountNotice quote={quote} dirty={dirty} canManage={canManage} />
      {dirty && <p className="text-xs text-muted-foreground">{t('saveFirst')}</p>}
      {send.error && <ErrorText>{errorMessage(send.error)}</ErrorText>}
      <Button type="button" size="sm" className={`w-full justify-center ${PHONE_TARGET}`} loading={send.isPending} disabled={dirty || waitsForApproval} onClick={sendNow}>
        {via === 'email' ? t('sendEmail') : t('sendLink')}
      </Button>
    </div>
  );
}

// A draft discounted above the org's threshold (#11936): what the discount is, where its approval stands, and the one step this person can take. Nothing shows while no threshold is set or the
// discount is within it. The buttons are plain ones: the panel sits inside the editor's form.
function QuoteDiscountNotice({ quote, dirty, canManage }: { quote: Quote; dirty: boolean; canManage: boolean }) {
  const t = useTranslations('quotes.discountApproval');
  const f = useFormat();
  const input = { quoteId: quote.id, version: quote.version };
  const request = useMutation({ mutationFn: () => client.crm.quotes.requestDiscountApproval(input), onSettled: refreshQuoteQueries });
  const decide = useMutation({ mutationFn: (approve: boolean) => client.crm.quotes.decideDiscount({ ...input, approve }), onSettled: refreshQuoteQueries });
  const discount = quote.discountApproval;
  if (!discount) return null;
  const { state } = discount;
  const error = request.error ?? decide.error;
  const busy = request.isPending || decide.isPending;
  return (
    <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground" data-testid="quote-discount-approval">
      <div role="status" className="space-y-0.5">
        <p className="font-medium">{t('above', { percent: f.decimal(discount.percent, 2), threshold: f.decimal(discount.thresholdPercent, 2) })}</p>
        <p className="text-xs text-muted-foreground">{t(canManage ? `manager.${state}` : `member.${state}`)}</p>
      </div>
      {!canManage && state === 'needed' && (
        <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} loading={request.isPending} disabled={dirty} onClick={() => request.mutate()}>
          {t('request')}
        </Button>
      )}
      {canManage && state !== 'approved' && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} loading={decide.isPending && decide.variables === true} disabled={dirty || busy} onClick={() => decide.mutate(true)}>
            {t('approve')}
          </Button>
          {state === 'requested' && (
            <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} loading={decide.isPending && decide.variables === false} disabled={dirty || busy} onClick={() => decide.mutate(false)}>
              {t('decline')}
            </Button>
          )}
        </div>
      )}
      {error && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}

// The links of a sent quote: when each opens until, whether it was opened, and a way to revoke it or make another.
export function QuoteLinks({ quote, canEdit }: { quote: Quote; canEdit: boolean }) {
  const t = useTranslations('quotes.send');
  const f = useFormat();
  const [made, setMade] = useState<QuoteLinkCreated | null>(null);
  const create = useMutation({
    mutationFn: () => client.crm.quotes.createLink({ quoteId: quote.id }),
    onSuccess: (link) => {
      setMade(link);
      refreshQuoteQueries();
    },
  });
  const revoke = useMutation({ mutationFn: (linkId: string) => client.crm.quotes.revokeLink({ linkId }), onSuccess: refreshQuoteQueries });
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-3.5" aria-label={t('links')} data-testid="quote-links">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-foreground">{t('links')}</h4>
        {canEdit && quote.status === 'sent' && (
          <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} loading={create.isPending} onClick={() => create.mutate()}>
            {t('newLink')}
          </Button>
        )}
      </div>
      {quote.firstViewedAt && <p className="text-xs text-muted-foreground">{t('firstViewed', { time: f.dateTime(quote.firstViewedAt) })}</p>}
      {made && <NewLink quote={quote} link={made} />}
      {quote.links.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('noLinks')}</p>
      ) : (
        <ul className="space-y-1.5 text-sm">
          {quote.links.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5" data-testid="quote-link">
              <span className="text-xs text-muted-foreground">
                {l.revokedAt ? <Badge variant="outline">{t('revoked')}</Badge> : l.live ? <Badge variant="success">{t('live')}</Badge> : <Badge variant="warning">{t('expiredLink')}</Badge>}{' '}
                {t('linkMeta', { until: f.date(l.expiresAt.slice(0, 10)), views: String(l.views) })}
              </span>
              {canEdit && l.live && (
                <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} loading={revoke.isPending && revoke.variables === l.id} onClick={() => revoke.mutate(l.id)}>
                  {t('revoke')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(create.error || revoke.error) && <ErrorText>{errorMessage(create.error ?? revoke.error)}</ErrorText>}
    </section>
  );
}

// The org's quote defaults and the letterhead the document prints: owners and admins only. An empty field prints nothing.
// The card in Settings (#3645); it says "Đã lưu" after Save. The logo saves on its own, as soon as it is picked.
export function QuoteSettingsForm() {
  const setting = useQuery(orpc.crm.quotes.setting.queryOptions({ input: {} }));
  if (setting.isPending) return null;
  if (setting.error || !setting.data) return <ErrorText>{errorMessage(setting.error)}</ErrorText>;
  return <SettingsFields initial={setting.data} />;
}

function SettingsFields({ initial }: { initial: { validDays: number; defaultVat: string; defaultTerms: string | null; phone: string | null; email: string | null; bankNote: string | null; logoFileId: string | null; discountApprovalThresholdPct?: string | null | undefined } }) {
  const qc = useQueryClient();
  const t = useTranslations('quotes.settings');
  const [validDays, setValidDays] = useState(String(initial.validDays));
  const [vat, setVat] = useState(initial.defaultVat);
  const [terms, setTerms] = useState(initial.defaultTerms ?? '');
  const [phone, setPhone] = useState(initial.phone ?? '');
  const [email, setEmail] = useState(initial.email ?? '');
  const [bank, setBank] = useState(initial.bankNote ?? '');
  // What this person typed, or null while they left it alone: then the field shows what is set now, also after a refetch.
  const [typedThreshold, setTypedThreshold] = useState<string | null>(null);
  const threshold = typedThreshold ?? initial.discountApprovalThresholdPct ?? '';
  const [saved, setSaved] = useState(false);
  // Typed with a comma or a point; empty is off. Sent only when typed, so saving a phone number never undoes a threshold another manager just set.
  const thresholdPct = threshold.trim().replace(',', '.');
  const thresholdValid = thresholdPct === '' || zQuoteDiscountThreshold.safeParse(thresholdPct).success;
  const save = useMutation({
    mutationFn: () =>
      client.crm.quotes.setSetting({ validDays: Number(validDays), defaultVat: vat, defaultTerms: terms.trim() || null, phone: phone.trim() || null, email: email.trim() || null, bankNote: bank.trim() || null, ...(typedThreshold === null ? {} : { discountApprovalThresholdPct: thresholdPct || null }) }),
    onSuccess: async () => {
      refreshQuoteQueries();
      setSaved(true);
      await qc.invalidateQueries({ queryKey: orpc.crm.quotes.setting.key() });
      setTypedThreshold(null);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    save.mutate();
  };
  const days = Number(validDays);
  const valid = Number.isInteger(days) && days >= QUOTE_VALID_DAYS_MIN && days <= QUOTE_VALID_DAYS_MAX;
  return (
    <form onSubmit={submit} onChange={() => setSaved(false)} className="grid gap-3 sm:grid-cols-2" aria-label={t('title')} data-testid="quote-settings">
      <Field label={t('validDays')} hint={t('validDaysHint', { min: String(QUOTE_VALID_DAYS_MIN), max: String(QUOTE_VALID_DAYS_MAX) })}>
        {(c) => <Input {...c} inputMode="numeric" value={validDays} onChange={(e) => setValidDays(e.target.value)} />}
      </Field>
      <Field label={t('defaultVat')}>
        {(c) => (
          <NativeSelect {...c} className="w-full" value={vat} onChange={(e) => setVat(e.target.value)}>
            {['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'].map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t('discountThreshold')} hint={t('discountThresholdHint')} error={thresholdValid ? undefined : t('discountThresholdInvalid')} className="sm:col-span-2">
        {(c) => <Input {...c} inputMode="decimal" autoComplete="off" maxLength={6} readOnly={save.isPending} className="sm:max-w-40" value={threshold} onChange={(e) => setTypedThreshold(e.target.value)} />}
      </Field>
      <Field label={t('phone')}>{(c) => <Input {...c} type="tel" maxLength={QUOTE_PHONE_MAX} value={phone} onChange={(e) => setPhone(e.target.value)} />}</Field>
      <Field label={t('email')}>{(c) => <Input {...c} type="email" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
      <QuoteLogoField fileId={initial.logoFileId} />
      <Field label={t('bankNote')} hint={t('bankNoteHint')} className="sm:col-span-2">
        {(c) => <Textarea {...c} rows={2} maxLength={QUOTE_BANK_NOTE_MAX} value={bank} onChange={(e) => setBank(e.target.value)} />}
      </Field>
      <Field label={t('defaultTerms')} className="sm:col-span-2">
        {(c) => <Textarea {...c} rows={3} maxLength={QUOTE_TEXT_MAX} value={terms} onChange={(e) => setTerms(e.target.value)} />}
      </Field>
      {save.error && (
        <div className="sm:col-span-2">
          <ErrorText>{errorMessage(save.error)}</ErrorText>
        </div>
      )}
      <div className="flex gap-2 sm:col-span-2">
        <Button type="submit" loading={save.isPending} disabled={!valid || !thresholdValid}>
          {t('save')}
        </Button>
        {saved && (
          <span role="status" className="self-center text-sm text-muted-foreground">
            {t('saved')}
          </span>
        )}
        {!valid && (
          <span className="self-center text-xs text-muted-foreground">{t('validDaysHint', { min: String(QUOTE_VALID_DAYS_MIN), max: String(QUOTE_VALID_DAYS_MAX) })}</span>
        )}
      </div>
    </form>
  );
}

// The event the reply box listens for: the text of a quote link for the open conversation (the person reads it, edits it and presses Send; nothing is sent here).
export const REPLY_INSERT_EVENT = 'ludy:reply-insert';
export interface ReplyInsert {
  conversationId: string;
  text: string;
}

// In the conversation's contact panel: the customer's sent quotes that still open, each with a button that makes a link and puts the message into the reply box. Where the
// conversation cannot be answered from here (the platform's window is closed), the email way of the quote is the offer.
export function QuoteReplyInsert({ conversationId, partyId, canReply, paused = false }: { conversationId: string; partyId: string; canReply: boolean; paused?: boolean }) {
  const t = useTranslations('quotes.send');
  const f = useFormat();
  const list = useQuery({ ...orpc.crm.quotes.list.queryOptions({ input: { partyId, status: 'sent', limit: 5 } }), enabled: !paused });
  const insert = useMutation({
    mutationFn: async (quote: QuoteSummary) => {
      const link = await client.crm.quotes.createLink({ quoteId: quote.id });
      const text = t('message', { number: quoteLabel(quote), total: f.money(quote.total, quote.currency ?? 'VND'), date: f.date(quote.validUntil), url: quoteUrl(link) });
      window.dispatchEvent(new CustomEvent<ReplyInsert>(REPLY_INSERT_EVENT, { detail: { conversationId, text } }));
    },
    onSuccess: refreshQuoteQueries,
  });
  const open = (list.data?.items ?? []).filter((q) => !q.expired);
  if (open.length === 0) return null;
  return (
    <div className="space-y-1" data-testid="quote-reply-insert">
      <h3 className="text-sm font-semibold text-foreground">{t('replyTitle')}</h3>
      {!canReply && <p className="text-xs text-muted-foreground">{t('replyClosed')}</p>}
      <ul className="divide-y divide-border rounded-md border border-border">
        {open.map((q) => (
          <li key={q.id} className="flex items-center justify-between gap-2 px-2 py-1.5">
            <span className="min-w-0 text-xs text-muted-foreground">
              <span className="block truncate text-foreground">{quoteLabel(q)}</span>
              {f.money(q.total, q.currency ?? 'VND')}
            </span>
            <Button type="button" size="sm" variant="outline" disabled={!canReply} loading={insert.isPending && insert.variables?.id === q.id} onClick={() => insert.mutate(q)}>
              {t('replyInsert')}
            </Button>
          </li>
        ))}
      </ul>
      {insert.error && <ErrorText>{errorMessage(insert.error)}</ErrorText>}
    </div>
  );
}
