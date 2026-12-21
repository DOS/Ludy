// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pre-meeting contact facts card (#4991 PM1, AI-free):
// Shows matching contacts for an upcoming calendar event, booking, or recorded meeting (up to 3),
// their open deals, latest sent quote, finance invoice summary, and newest 5 inbound messages under caller RLS.
// Supports private per-member draft saving ("Keep as draft") and explicit second-click handoff to meeting notes.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingBriefDraft, MeetingBriefTargetKind, MeetingFactsContact, MeetingResearchOutput, MeetingResearchWebsiteOutcome } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import {
  CONTACT_BRIEF_DRAFT_MAX_CHARS,
  buildContactBriefCopyText,
  copyPlainText,
  getContactBriefCharBudget,
  isSaveShortcutKey,
  readInstalledModulesSafe,
} from '../lib/meeting-governance-handoffs-workbench.ts';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const DRAFT_MAX_CHARS = CONTACT_BRIEF_DRAFT_MAX_CHARS;

export interface DraftFormatLabels {
  heading: string;
  deals: string;
  noDeals: string;
  quote: string;
  noQuote: string;
  quoteExpired: string;
  quoteStatus: Record<'sent' | 'accepted' | 'declined' | 'superseded', string>;
  invoices: string;
  invoicesSummary: (openCount: number, overdueFormatted: string, lastInvoiceDate: string, lastPaidDate: string) => string;
  messages: string;
  noMessages: string;
  noDate: string;
  researchHeading?: string;
  researchWebsiteQuote?: (quote: string) => string;
}

export interface DraftFormatters {
  money: (value: string) => string;
  date: (value: string) => string;
}

const STRICT_SIGNED_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

export function isNonZeroDecimal(value: string): boolean {
  if (typeof value !== 'string' || !STRICT_SIGNED_DECIMAL_RE.test(value)) {
    return false;
  }
  return /[1-9]/.test(value);
}

export function isImeComposingKeyEvent(event: {
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  nativeEvent?: { isComposing?: boolean | undefined; keyCode?: number | undefined } | null | undefined;
}): boolean {
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}

function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

// Formats deterministic pre-meeting contact facts into plain text for a private draft or meeting note.
export function formatContactBriefDraft(
  contact: MeetingFactsContact,
  labels: DraftFormatLabels,
  format: DraftFormatters,
  research?: MeetingResearchOutput | null,
): string {
  const lines: string[] = [labels.heading];

  lines.push(`${labels.deals}:`);
  if (contact.deals.length === 0) {
    lines.push(`- ${labels.noDeals}`);
  } else {
    for (const deal of contact.deals) {
      const parts = [deal.title, deal.stage];
      if (deal.amount !== null) parts.push(format.money(deal.amount));
      if (deal.expectedClose !== null) parts.push(format.date(deal.expectedClose));
      lines.push(`- ${parts.join(' | ')}`);
    }
  }

  lines.push(`${labels.quote}:`);
  if (!contact.latestQuote) {
    lines.push(`- ${labels.noQuote}`);
  } else {
    const q = contact.latestQuote;
    const statusText = q.expired ? labels.quoteExpired : labels.quoteStatus[q.status];
    lines.push(`- ${q.label} | ${format.money(q.total)} | ${statusText} | ${format.date(q.validUntil)}`);
  }

  if (contact.invoices) {
    lines.push(`${labels.invoices}:`);
    lines.push(
      `- ${labels.invoicesSummary(
        contact.invoices.openCount,
        format.money(contact.invoices.overdueAmount),
        contact.invoices.lastInvoiceDate ? format.date(contact.invoices.lastInvoiceDate) : labels.noDate,
        contact.invoices.lastPaidDate ? format.date(contact.invoices.lastPaidDate) : labels.noDate,
      )}`,
    );
  }

  lines.push(`${labels.messages}:`);
  if (contact.messages.length === 0) {
    lines.push(`- ${labels.noMessages}`);
  } else {
    for (const msg of contact.messages) {
      lines.push(`- ${msg}`);
    }
  }

  if (research?.ai === 'ok' && research.summary) {
    if (labels.researchHeading) lines.push('', `${labels.researchHeading}:`);
    lines.push(research.summary);
    for (const point of research.points) {
      lines.push(`- ${point}`);
    }
    for (const quote of research.websiteQuotes) {
      lines.push(`- ${labels.researchWebsiteQuote ? labels.researchWebsiteQuote(quote) : `“${quote}” (từ trang web của họ)`}`);
    }
  }

  return truncateCodePoints(lines.join('\n'), DRAFT_MAX_CHARS);
}

const WEBSITE_NOTICE_OUTCOMES: ReadonlySet<MeetingResearchWebsiteOutcome> = new Set([
  'blocked',
  'redirect_blocked',
  'forbidden',
  'rate_limited',
  'challenge',
  'timeout',
  'not_html',
  'failed',
]);

function ContactFactItem({
  slug,
  contact,
  targetKind,
  targetId,
  linkedMeetingId,
  canPutToNotes,
  meetingsEnabled,
  aiOn,
  draft,
}: {
  slug: string;
  contact: MeetingFactsContact;
  targetKind: MeetingBriefTargetKind;
  targetId: string;
  linkedMeetingId: string | null;
  canPutToNotes: boolean;
  meetingsEnabled: boolean;
  aiOn: boolean | undefined;
  draft: MeetingBriefDraft | undefined;
}) {
  const t = useTranslations('meetings.briefFacts');
  const f = useFormat();
  const inputId = useId();
  const hintId = useId();
  const researchHeadingId = useId();
  const [editedText, setEditedText] = useState<string | null>(null);
  // The stamp of the draft the typed text is based on (#5926): taken when the typing starts and after each save, so a draft that another tab saved and the list then reloaded is still caught. Undefined while
  // nothing is typed: a save then names the draft as it is shown.
  const editBaseRef = useRef<string | null | undefined>(undefined);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [truncatedNotice, setTruncatedNotice] = useState(false);
  const [readWebsite, setReadWebsite] = useState(false);
  const [research, setResearch] = useState<MeetingResearchOutput | null>(null);
  const [researchError, setResearchError] = useState<string | null>(null);
  const [localAiOff, setLocalAiOff] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [mutationError, setMutationError] = useState<{ targetKey: string; error: unknown } | null>(null);
  const mountedRef = useRef(true);
  const targetIdentity = `${slug}:${targetKind}:${targetId}:${contact.partyId}`;
  const activeTargetKeyRef = useRef(targetIdentity);
  activeTargetKeyRef.current = targetIdentity;
  const lastTargetIdentityRef = useRef(targetIdentity);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyEpochRef = useRef(0);
  const mutationTokenRef = useRef(0);
  const researchInFlightRef = useRef<number | null>(null);
  const draftMutationInFlightRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyEpochRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (lastTargetIdentityRef.current === targetIdentity) return;
    lastTargetIdentityRef.current = targetIdentity;
    editBaseRef.current = undefined;
    copyEpochRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    researchInFlightRef.current = null;
    draftMutationInFlightRef.current = null;
    setEditedText(null);
    setStatusMessage(null);
    setTruncatedNotice(false);
    setReadWebsite(false);
    setResearch(null);
    setResearchError(null);
    setLocalAiOff(false);
    setCopyState('idle');
    setMutationError(null);
  }, [targetIdentity]);

  const runResearch = useMutation({
    mutationFn: async (vars: { confirmWebsite: boolean; token: number }): Promise<MeetingResearchOutput> =>
      orpc.crm.contacts.meetingResearch.call({
        targetKind,
        targetId,
        partyId: contact.partyId,
        readWebsite: vars.confirmWebsite,
        ...(vars.confirmWebsite && contact.websiteUrl ? { expectedWebsiteUrl: contact.websiteUrl } : {}),
      }),
    onMutate: () => ({ reqTargetKey: activeTargetKeyRef.current }),
    onSuccess: (data, _vars, context) => {
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      setResearch(data);
      setResearchError(null);
      setLocalAiOff(data.ai === 'off');
    },
    onError: (_err, _vars, context) => {
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      setResearchError(t('researchAiFailed'));
    },
    onSettled: (_data, _err, vars) => {
      if (researchInFlightRef.current === vars.token) {
        researchInFlightRef.current = null;
      }
    },
  });

  const handleAskDy = () => {
    if (researchInFlightRef.current !== null || runResearch.isPending) return;
    if (aiOn === false) {
      setLocalAiOff(true);
      setResearchError(null);
      return;
    }
    const token = mutationTokenRef.current + 1;
    mutationTokenRef.current = token;
    researchInFlightRef.current = token;
    setLocalAiOff(false);
    setResearchError(null);
    runResearch.mutate({ confirmWebsite: Boolean(contact.websiteUrl && readWebsite), token });
  };

  const invalidateDrafts = (kind: MeetingBriefTargetKind, id: string) =>
    queryClient.invalidateQueries({
      queryKey: orpc.meetings.briefDraft.list.key({ input: { targetKind: kind, targetId: id } }),
    });

  // Query keys for briefDraft.list and notesGet do not embed org slug, so callers fence
  // invalidation behind mountedRef + activeTargetKeyRef (which includes slug) to prevent
  // a late settlement from a prior org or target from churning the active screen's cache (#11238).
  const invalidateScopedDrafts = (sourceKind?: MeetingBriefTargetKind, sourceId?: string) => {
    void invalidateDrafts(targetKind, targetId);
    if (sourceKind && sourceId && (sourceKind !== targetKind || sourceId !== targetId)) {
      void invalidateDrafts(sourceKind, sourceId);
    }
    if (linkedMeetingId && (targetKind !== 'meeting' || targetId !== linkedMeetingId)) {
      void invalidateDrafts('meeting', linkedMeetingId);
    }
  };

  const saveDraft = useMutation({
    mutationFn: (vars: { body: string; token: number }) =>
      orpc.meetings.briefDraft.save.call({
        targetKind: draft?.targetKind ?? targetKind,
        targetId: draft?.targetId ?? targetId,
        partyId: contact.partyId,
        body: vars.body,
        // The draft this text was written over (null when there was none): a draft changed or removed since is refused, DRAFT_STALE (#5926).
        basedOn: editBaseRef.current === undefined ? (draft?.updatedAt ?? null) : editBaseRef.current,
      }),
    onMutate: () => {
      clearFeedback('save');
      return { reqTargetKey: activeTargetKeyRef.current };
    },
    onSuccess: (res, _vars, context) => {
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      invalidateScopedDrafts(res.draft.targetKind, res.draft.targetId);
      setMutationError(null);
      editBaseRef.current = res.draft.updatedAt;
      setEditedText(res.draft.body);
      setTruncatedNotice(false);
      setStatusMessage(t('draftSaved'));
    },
    onError: (err, _vars, context) => {
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      setMutationError({ targetKey: context.reqTargetKey, error: err });
    },
    onSettled: (_data, _err, vars) => {
      if (draftMutationInFlightRef.current === vars.token) {
        draftMutationInFlightRef.current = null;
      }
    },
  });

  const removeDraft = useMutation({
    mutationFn: (vars: { targetKind: MeetingBriefTargetKind; targetId: string; token: number }) =>
      orpc.meetings.briefDraft.remove.call({
        targetKind: vars.targetKind,
        targetId: vars.targetId,
        partyId: contact.partyId,
      }),
    onMutate: () => {
      clearFeedback('remove');
      return { reqTargetKey: activeTargetKeyRef.current };
    },
    onSuccess: (_res, vars, context) => {
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      invalidateScopedDrafts(vars.targetKind, vars.targetId);
      setMutationError(null);
      editBaseRef.current = undefined;
      setEditedText(null);
      setTruncatedNotice(false);
      setStatusMessage(t('draftRemoved'));
    },
    onError: (err, _vars, context) => {
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      setMutationError({ targetKey: context.reqTargetKey, error: err });
    },
    onSettled: (_data, _err, vars) => {
      if (draftMutationInFlightRef.current === vars.token) {
        draftMutationInFlightRef.current = null;
      }
    },
  });

  const putToNotes = useMutation({
    mutationFn: async (_vars: { token: number }) => {
      if (!linkedMeetingId) return null;
      const reqTargetKey = activeTargetKeyRef.current;
      const sourceKind = draft?.targetKind ?? targetKind;
      const sourceId = draft?.targetId ?? targetId;
      const trimmedEdit = editedText?.trim() ?? '';
      let savedDraft: MeetingBriefDraft | null = null;
      if (draft && trimmedEdit !== '' && trimmedEdit !== draft.body.trim()) {
        const saved = await orpc.meetings.briefDraft.save.call({
          targetKind: sourceKind,
          targetId: sourceId,
          partyId: contact.partyId,
          body: trimmedEdit,
          basedOn: editBaseRef.current === undefined ? draft.updatedAt : editBaseRef.current,
        });
        if (!mountedRef.current || activeTargetKeyRef.current !== reqTargetKey) {
          return null;
        }
        savedDraft = saved.draft;
        editBaseRef.current = saved.draft.updatedAt;
        setEditedText(saved.draft.body);
      }
      try {
        const res = await orpc.meetings.briefDraft.putToNotes.call({
          targetKind: sourceKind,
          targetId: sourceId,
          partyId: contact.partyId,
          meetingId: linkedMeetingId,
        });
        return { res, sourceKind, sourceId };
      } catch (error) {
        if (savedDraft !== null && mountedRef.current && activeTargetKeyRef.current === reqTargetKey) {
          invalidateScopedDrafts(sourceKind, sourceId);
        }
        throw error;
      }
    },
    onMutate: () => {
      clearFeedback('put');
      return { reqTargetKey: activeTargetKeyRef.current };
    },
    onSuccess: (data, _vars, context) => {
      if (!data) return;
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      invalidateScopedDrafts(data.sourceKind, data.sourceId);
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.results.notesGet.key({ input: { meetingId: data.res.meetingId } }),
      });
      setMutationError(null);
      if (data.res.truncated) {
        setStatusMessage(null);
        setTruncatedNotice(true);
      } else {
        setTruncatedNotice(false);
        setStatusMessage(t('addedToNotes'));
      }
    },
    onError: (err, _vars, context) => {
      if (!mountedRef.current || context?.reqTargetKey !== activeTargetKeyRef.current) return;
      setMutationError({ targetKey: context.reqTargetKey, error: err });
    },
    onSettled: (_data, _err, vars) => {
      if (draftMutationInFlightRef.current === vars.token) {
        draftMutationInFlightRef.current = null;
      }
    },
  });

  function clearFeedback(active?: 'save' | 'remove' | 'put'): void {
    setStatusMessage(null);
    setTruncatedNotice(false);
    setMutationError(null);
    if (active !== 'save' && !saveDraft.isPending) saveDraft.reset();
    if (active !== 'remove' && !removeDraft.isPending) removeDraft.reset();
    if (active !== 'put' && !putToNotes.isPending) putToNotes.reset();
  }

  const builtDraft = formatContactBriefDraft(
    contact,
    {
      heading: t('draftHeading', { name: contact.contactName }),
      deals: t('dealsTitle'),
      noDeals: t('noDeals'),
      quote: t('quoteTitle'),
      noQuote: t('noQuote'),
      quoteExpired: t('quoteExpired'),
      quoteStatus: {
        sent: t('quoteStatus.sent'),
        accepted: t('quoteStatus.accepted'),
        declined: t('quoteStatus.declined'),
        superseded: t('quoteStatus.superseded'),
      },
      invoices: t('invoicesTitle'),
      invoicesSummary: (openCount, overdueFormatted, lastInvoiceDate, lastPaidDate) =>
        t('invoicesDraftLine', {
          openCount: String(openCount),
          overdue: overdueFormatted,
          lastInvoice: lastInvoiceDate,
          lastPaid: lastPaidDate,
        }),
      messages: t('messagesTitle'),
      noMessages: t('noMessages'),
      noDate: t('noDate'),
      researchHeading: t('researchHeading'),
      researchWebsiteQuote: (quote) => t('researchWebsiteQuote', { quote }),
    },
    {
      money: (val) => f.money(val),
      date: (val) => f.date(val),
    },
    research,
  );

  const researchWebsiteNotice = (() => {
    const out = research?.websiteOutcome;
    if (!out || !WEBSITE_NOTICE_OUTCOMES.has(out)) return null;
    switch (out) {
      case 'blocked':
        return t('researchWebsiteReasons.blocked');
      case 'redirect_blocked':
        return t('researchWebsiteReasons.redirect_blocked');
      case 'forbidden':
        return t('researchWebsiteReasons.forbidden');
      case 'rate_limited':
        return t('researchWebsiteReasons.rate_limited');
      case 'challenge':
        return t('researchWebsiteReasons.challenge');
      case 'timeout':
        return t('researchWebsiteReasons.timeout');
      case 'not_html':
        return t('researchWebsiteReasons.not_html');
      case 'failed':
        return t('researchWebsiteReasons.failed');
      default:
        return null;
    }
  })();

  const researchStatusText = (() => {
    if (aiOn === false || localAiOff || research?.ai === 'off') return t('researchAiOff');
    if (researchError) return researchError;
    if (!research) return null;
    switch (research.ai) {
      case 'paused':
        return t('researchAiPaused');
      case 'budget':
        return t('researchAiBudget');
      case 'busy':
        return t('researchAiBusy');
      case 'failed':
        return t('researchAiFailed');
      case 'refused':
        return t('researchAiRefused');
      case 'ok':
        return researchWebsiteNotice;
      default:
        return null;
    }
  })();

  const currentBody = editedText ?? draft?.body ?? '';
  const hasSavedDraft = draft !== undefined;
  const dirty = hasSavedDraft && editedText !== null && editedText.trim() !== draft.body.trim();
  const busy = saveDraft.isPending || removeDraft.isPending || putToNotes.isPending;
  const activeError = mutationError?.targetKey === targetIdentity ? mutationError.error : null;
  const overdueNonZero = contact.invoices !== null && isNonZeroDecimal(contact.invoices.overdueAmount);
  const charBudget = getContactBriefCharBudget(currentBody, DRAFT_MAX_CHARS);
  const overLimit = charBudget.used > charBudget.max;

  const triggerSaveDraft = (body: string) => {
    if (draftMutationInFlightRef.current !== null || busy) return;
    if (body.trim() === '' || getContactBriefCharBudget(body, DRAFT_MAX_CHARS).used > DRAFT_MAX_CHARS) return;
    const token = mutationTokenRef.current + 1;
    mutationTokenRef.current = token;
    draftMutationInFlightRef.current = token;
    saveDraft.mutate({ body, token });
  };

  const triggerRemoveDraft = (d: { targetKind: MeetingBriefTargetKind; targetId: string }) => {
    if (draftMutationInFlightRef.current !== null || busy) return;
    const token = mutationTokenRef.current + 1;
    mutationTokenRef.current = token;
    draftMutationInFlightRef.current = token;
    removeDraft.mutate({ ...d, token });
  };

  const triggerPutToNotes = () => {
    if (draftMutationInFlightRef.current !== null || busy || !linkedMeetingId || currentBody.trim() === '' || overLimit) return;
    const token = mutationTokenRef.current + 1;
    mutationTokenRef.current = token;
    draftMutationInFlightRef.current = token;
    putToNotes.mutate({ token });
  };

  const handleCopyBrief = async () => {
    const epoch = copyEpochRef.current + 1;
    copyEpochRef.current = epoch;
    const reqTargetKey = activeTargetKeyRef.current;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const text = buildContactBriefCopyText(currentBody, builtDraft);
    const copied = await copyPlainText(text);
    if (!mountedRef.current || copyEpochRef.current !== epoch || activeTargetKeyRef.current !== reqTargetKey) {
      return;
    }
    setCopyState(copied ? 'copied' : 'failed');
    copyTimerRef.current = setTimeout(() => {
      if (!mountedRef.current || copyEpochRef.current !== epoch || activeTargetKeyRef.current !== reqTargetKey) return;
      setCopyState('idle');
      copyTimerRef.current = null;
    }, copied ? 2500 : 4000);
  };

  return (
    <article className="space-y-3 rounded-lg border border-border bg-background/60 p-3" data-testid="contact-facts-item">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 break-words text-sm font-semibold text-foreground" data-testid="contact-facts-name">
          {contact.contactName}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={() => void handleCopyBrief()}
            data-testid="contact-facts-copy-brief"
          >
            {t('workbench.copyBrief')}
          </Button>
          <Link to="/$slug/contacts" params={{ slug }} className="inline-flex min-h-7 max-md:min-h-11 items-center text-xs font-medium text-link underline underline-offset-4">
            {t('openContacts')}
          </Link>
        </div>
      </div>
      {copyState !== 'idle' && (
        <p role="status" aria-live="polite" className="text-xs text-foreground" data-testid="contact-facts-copy-status">
          {copyState === 'copied' ? t('workbench.copiedBrief') : t('workbench.copyFailed')}
        </p>
      )}

      <section className="space-y-1 text-sm" data-testid="contact-facts-deals">
        <h4 className="text-xs font-medium text-muted-foreground">{t('dealsTitle')}</h4>
        {contact.deals.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('noDeals')}</p>
        ) : (
          <ul className="space-y-1">
            {contact.deals.map((deal) => (
              <li key={deal.dealId} className="flex flex-wrap items-center gap-2">
                <Link to="/$slug/deals" params={{ slug }} className="inline-flex min-h-7 max-md:min-h-11 items-center min-w-0 break-words font-medium text-link underline underline-offset-4">
                  {deal.title}
                </Link>
                {deal.stage !== '' && <Badge variant="outline">{deal.stage}</Badge>}
                {deal.amount !== null && <span className="tabular-nums text-foreground">{f.money(deal.amount)}</span>}
                {deal.expectedClose && <span className="text-xs text-muted-foreground">{t('closeOn', { date: f.date(deal.expectedClose) })}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-1 text-sm" data-testid="contact-facts-quote">
        <h4 className="text-xs font-medium text-muted-foreground">{t('quoteTitle')}</h4>
        {contact.latestQuote === null ? (
          <p className="text-xs text-muted-foreground">{t('noQuote')}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium text-foreground">{contact.latestQuote.label}</span>
            <span className="tabular-nums text-foreground">{f.money(contact.latestQuote.total)}</span>
            <Badge variant={contact.latestQuote.expired ? 'warning' : 'outline'}>
              {contact.latestQuote.expired ? t('quoteExpired') : t(`quoteStatus.${contact.latestQuote.status}`)}
            </Badge>
            <span className="text-muted-foreground">{t('validUntil', { date: f.date(contact.latestQuote.validUntil) })}</span>
            {contact.latestQuote.sentOn && (
              <span className="text-muted-foreground">{t('sentOn', { date: f.date(contact.latestQuote.sentOn) })}</span>
            )}
          </div>
        )}
      </section>

      {contact.invoices && (
        <section className="space-y-1 text-sm" data-testid="contact-facts-invoices">
          <h4 className="text-xs font-medium text-muted-foreground">{t('invoicesTitle')}</h4>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="tabular-nums text-foreground">{t('invoicesOpen', { count: String(contact.invoices.openCount) })}</span>
            {overdueNonZero ? (
              <Badge variant="warning" data-testid="contact-facts-overdue">
                {t('overdueAmount', { amount: f.money(contact.invoices.overdueAmount) })}
              </Badge>
            ) : (
              <span className="text-muted-foreground">{t('noOverdue')}</span>
            )}
            <span className="text-muted-foreground">
              {t('lastInvoice', { date: contact.invoices.lastInvoiceDate ? f.date(contact.invoices.lastInvoiceDate) : t('noDate') })}
            </span>
            <span className="text-muted-foreground">
              {t('lastPaid', { date: contact.invoices.lastPaidDate ? f.date(contact.invoices.lastPaidDate) : t('noDate') })}
            </span>
          </div>
        </section>
      )}

      <section className="space-y-1 text-sm" data-testid="contact-facts-messages">
        <h4 className="text-xs font-medium text-muted-foreground">{t('messagesTitle')}</h4>
        {contact.messages.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('noMessages')}</p>
        ) : (
          <ul className="space-y-1 text-xs text-foreground">
            {contact.messages.map((message, i) => (
              <li key={i} className="whitespace-pre-wrap break-words rounded border border-border/60 bg-muted/20 px-2 py-1">
                {message}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2 border-t border-border pt-2" aria-labelledby={researchHeadingId} data-testid="contact-facts-research">
        <h4 id={researchHeadingId} className="text-xs font-medium text-muted-foreground">
          {t('researchHeading')}
        </h4>
        {contact.websiteUrl && (
          <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-1.5 text-xs text-foreground">
            <Checkbox
              className="mt-0.5"
              checked={readWebsite}
              onCheckedChange={(checked) => setReadWebsite(checked === true)}
              data-testid="contact-facts-website-confirm"
            />
            <span className="min-w-0 break-all">{t('researchConfirmWebsite', { url: contact.websiteUrl })}</span>
          </label>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-11"
            disabled={runResearch.isPending}
            onClick={handleAskDy}
            data-testid="contact-facts-research-btn"
          >
            {runResearch.isPending ? t('researchRunning') : t('researchSubmit')}
          </Button>
          {contact.websiteUrl && readWebsite && !runResearch.isPending && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11"
              onClick={() => setReadWebsite(false)}
              data-testid="contact-facts-website-skip"
            >
              {t('researchSkipWebsite')}
            </Button>
          )}
        </div>
        {researchStatusText && (
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="contact-facts-research-status">
            {researchStatusText}
          </p>
        )}
        {research?.ai === 'ok' && research.summary && (
          <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm" data-testid="contact-facts-research-result">
            <p className="text-xs font-medium text-muted-foreground">{t('researchDraftBadge')}</p>
            <p className="break-words text-foreground" data-testid="contact-facts-research-summary">
              {research.summary}
            </p>
            {research.points.length > 0 && (
              <ul className="list-disc space-y-1 pl-4 text-foreground" data-testid="contact-facts-research-points">
                {research.points.map((point, idx) => (
                  <li key={idx} className="break-words">
                    {point}
                  </li>
                ))}
              </ul>
            )}
            {research.websiteQuotes.length > 0 && (
              <ul className="space-y-1 border-t border-border pt-2 text-xs text-muted-foreground" data-testid="contact-facts-research-quotes">
                {research.websiteQuotes.map((quote, idx) => (
                  <li key={idx} className="break-words">
                    {t('researchWebsiteQuote', { quote })}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {meetingsEnabled && (
        <div className="space-y-2 border-t border-border pt-2" data-testid="contact-facts-draft-section">
          {!hasSavedDraft ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-9"
                loading={saveDraft.isPending}
                disabled={busy}
                onClick={() => triggerSaveDraft(builtDraft)}
                data-testid="contact-facts-keep-draft"
              >
                {t('keepDraft')}
              </Button>
              <span className="text-xs text-muted-foreground">{t('draftPrivateHint')}</span>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={inputId} className="text-xs font-medium text-foreground">
                  {t('draftLabel')}
                </Label>
                <span
                  className={
                    charBudget.atLimit
                      ? 'text-xs font-medium tabular-nums text-destructive'
                      : charBudget.nearLimit
                        ? 'text-xs font-medium tabular-nums text-warning'
                        : 'text-xs tabular-nums text-muted-foreground'
                  }
                  data-testid="contact-facts-char-count"
                >
                  {t('workbench.charCount', { count: String(charBudget.used), max: String(charBudget.max) })}
                </span>
              </div>
              <Textarea
                id={inputId}
                rows={5}
                value={currentBody}
                disabled={busy}
                aria-invalid={overLimit || undefined}
                onChange={(e) => {
                  clearFeedback();
                  if (editedText === null) editBaseRef.current = draft?.updatedAt ?? null;
                  setEditedText(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.defaultPrevented || e.repeat || isImeComposingKeyEvent(e)) return;
                  if (isSaveShortcutKey(e) && dirty && currentBody.trim() !== '' && !overLimit && !busy && draftMutationInFlightRef.current === null) {
                    e.preventDefault();
                    triggerSaveDraft(currentBody.trim());
                  }
                }}
                aria-describedby={hintId}
                className="text-sm"
                data-testid="contact-facts-draft-input"
              />
              <p id={hintId} className="text-xs text-muted-foreground">
                {t('draftPrivateHint')} {t('workbench.saveShortcutHint')}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {dirty && currentBody.trim() !== '' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 md:min-h-9"
                    loading={saveDraft.isPending}
                    disabled={busy || overLimit}
                    onClick={() => triggerSaveDraft(currentBody.trim())}
                    data-testid="contact-facts-update-draft"
                  >
                    {t('updateDraft')}
                  </Button>
                )}
                {canPutToNotes && linkedMeetingId && (
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 md:min-h-9"
                    loading={putToNotes.isPending}
                    disabled={busy || currentBody.trim() === '' || overLimit}
                    onClick={triggerPutToNotes}
                    data-testid="contact-facts-put-to-notes"
                  >
                    {t('putToNotes')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11 md:min-h-9"
                  loading={removeDraft.isPending}
                  disabled={busy}
                  onClick={() => triggerRemoveDraft({ targetKind: draft.targetKind, targetId: draft.targetId })}
                  data-testid="contact-facts-remove-draft"
                >
                  {t('removeDraft')}
                </Button>
              </div>
            </div>
          )}
          {statusMessage && (
            <p role="status" aria-live="polite" className="text-xs text-foreground" data-testid="contact-facts-status">
              {statusMessage}
            </p>
          )}
          {truncatedNotice && (
            <Alert
              role="status"
              aria-live="polite"
              className="border-warning/40 bg-warning/10 text-xs text-foreground"
              data-testid="contact-facts-truncated-notice"
            >
              {t('addedToNotesTruncated')}
            </Alert>
          )}
          {activeError !== null && <ErrorText>{errorMessage(activeError)}</ErrorText>}
        </div>
      )}
    </article>
  );
}

export interface ContactMeetingFactsProps {
  slug: string;
  targetKind: MeetingBriefTargetKind;
  targetId: string;
  linkedMeetingId?: string | null;
  isRecorder?: boolean;
  collapsible?: boolean;
  rowLabel?: string;
  canRead?: boolean;
  className?: string;
}

export function ContactMeetingFacts({
  slug,
  targetKind,
  targetId,
  linkedMeetingId = null,
  isRecorder,
  collapsible = false,
  rowLabel,
  canRead,
  className,
}: ContactMeetingFactsProps) {
  const t = useTranslations('meetings.briefFacts');
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const targetKey = `${slug}:${targetKind}:${targetId}`;
  const lastTargetKeyRef = useRef(targetKey);

  useEffect(() => {
    if (lastTargetKeyRef.current === targetKey) return;
    lastTargetKeyRef.current = targetKey;
    setOpen(false);
  }, [targetKey]);

  useModulesVersion();
  const modules = readInstalledModulesSafe(installedModules);
  const crmOn = modules.includes('crm');
  const meetingsOn = modules.includes('meetings');
  const org = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: crmOn && canRead === undefined,
    ...READ_ONCE,
  });

  const allowed = crmOn && (canRead ?? (org.data !== undefined && org.data.role !== 'viewer'));
  const expanded = allowed && (!collapsible || open);

  const facts = useQuery({
    ...orpc.crm.contacts.meetingFacts.queryOptions({ input: { targetKind, targetId } }),
    enabled: expanded,
    ...READ_ONCE,
    retry: false,
  });

  const ai = useAiAvailability('crm', { enabled: expanded });
  // What the children read: false when the meter says there is no model on this system, true when it says there is, undefined while it is not known.
  const aiOn = ai.status === 'unknown' ? undefined : ai.status !== 'off';

  const hasContacts = (facts.data?.contacts.length ?? 0) > 0;
  const drafts = useQuery({
    ...orpc.meetings.briefDraft.list.queryOptions({ input: { targetKind, targetId } }),
    enabled: expanded && hasContacts && meetingsOn,
    ...READ_ONCE,
  });

  const meetingQuery = useQuery({
    ...orpc.meetings.get.queryOptions({ input: { meetingId: linkedMeetingId ?? '' } }),
    enabled: expanded && hasContacts && meetingsOn && linkedMeetingId !== null && isRecorder === undefined,
    ...READ_ONCE,
    retry: false,
  });

  if (!allowed) return null;

  const toggleLabel = open ? t('hide') : t('show');
  const toggleAriaLabel = rowLabel
    ? open
      ? t('hideFor', { name: rowLabel })
      : t('showFor', { name: rowLabel })
    : undefined;

  const effectiveRecorder = isRecorder ?? meetingQuery.data?.isRecorder ?? false;
  const draftByParty = new Map((drafts.data?.drafts ?? []).map((d) => [d.partyId, d]));

  if (!collapsible) {
    if (facts.isPending || facts.error || !facts.data || facts.data.contacts.length === 0) {
      return null;
    }
    return (
      <Card data-testid="contact-meeting-facts">
        <CardHeader>
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">
            {t('title')}
          </CardTitle>
          <CardDescription className="text-xs text-muted-foreground">{t('subtitle')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {facts.data.contacts.map((contact) => (
            <ContactFactItem
              key={`${slug}:${targetKind}:${targetId}:${contact.partyId}`}
              slug={slug}
              contact={contact}
              targetKind={targetKind}
              targetId={targetId}
              linkedMeetingId={linkedMeetingId}
              canPutToNotes={Boolean(linkedMeetingId && effectiveRecorder)}
              meetingsEnabled={meetingsOn}
              aiOn={aiOn}
              draft={draftByParty.get(contact.partyId)}
            />
          ))}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className={className ? `space-y-2 ${className}` : 'space-y-2'} data-testid="contact-meeting-facts-box">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="min-h-11 md:min-h-9"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={toggleAriaLabel}
        data-testid="contact-facts-toggle"
      >
        {toggleLabel}
      </Button>
      {open && (
        <div id={panelId} className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="contact-meeting-facts">
          <div className="space-y-0.5">
            <p role="heading" aria-level={2} className="text-sm font-medium text-foreground">{t('title')}</p>
            <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>
          {facts.isPending && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="contact-facts-loading">
              {t('loading')}
            </p>
          )}
          {facts.error && <ErrorText>{errorMessage(facts.error)}</ErrorText>}
          {facts.data && facts.data.contacts.length === 0 && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="contact-facts-empty">
              {t('empty')}
            </p>
          )}
          {facts.data && facts.data.contacts.length > 0 && (
            <div className="space-y-3">
              {facts.data.contacts.map((contact) => (
                <ContactFactItem
                  key={`${slug}:${targetKind}:${targetId}:${contact.partyId}`}
                  slug={slug}
                  contact={contact}
                  targetKind={targetKind}
                  targetId={targetId}
                  linkedMeetingId={linkedMeetingId}
                  canPutToNotes={Boolean(linkedMeetingId && effectiveRecorder)}
                  meetingsEnabled={meetingsOn}
                  aiOn={aiOn}
                  draft={draftByParty.get(contact.partyId)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
