// SPDX-License-Identifier: AGPL-3.0-only
// The panel that boosts a published Social post (ads W3, issue #3834, plan docs/plan/ads-write.md section 10; inline approval #8207):
// the shared side panel (Sheet, DESIGN.md 4.5) with the goal, the most to spend, the days and the audience preset. It makes a draft
// from the post (`ads.draftBoost`, the very draft the campaign builder makes) and then shows what an approver will sign: the largest
// amount it can spend and what is still to fix. An owner or an admin asks for the approval with the same request as any plan
// (`ads.requestChange`, campaign_launch); a member only drafts. Once sent (or when opening a post with a pending boost proposal,
// including Uy's autoboost proposals), an eligible approver sees the same shared `AdsProposalCard` inline with amount, period, spend
// caps, an explicit "Cho phép chi ..." approve button, and the exact same step-up MFA dialog as the Inbox. Nothing is auto-approved:
// the proposal is recorded first and approved only by a separate explicit click through `kernel.proposal.approve`.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ADS_BOOST_LIMITS, zAdsBudget, type AdsBoostAudience, type AdsBoostDrafted, type AdsBoostGoal, type AdsBoostOptions, type AdsCapView } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { keyFor, type KeyHolder } from '../lib/ads.ts';
import { issueText } from '../lib/ads-campaigns.ts';
import { visibleBidi } from '../lib/ads-change.ts';
import { audienceText, BOOST_AUDIENCES, BOOST_DAYS, boostCopy, boostDefaults, boostGoals, boostLink, boostPage, goalHintText, goalText, type BoostDefaults, type BoostPost } from '../lib/ads-boost.ts';
import { parseMoneyInput } from '../lib/money-input.ts';
import { toast } from '../lib/toast.ts';
import { AdsProposalCard } from './ads-proposal-card.tsx';
import { FormPanel } from './form-panel.tsx';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { StepUpDialog } from './two-factor.tsx';
import { CardSkeleton, ErrorText, Field, focusFirstInvalid } from './ui.tsx';

// The boosts of posts, and the drafts and committed spend they make, are read again after a draft, request, or inline approval.
export const refreshBoosts = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.ads.boostStates.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.campaignDrafts.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.campaignDraft.key() }),
  ]);

const budgetOk = (text: string): string | null => {
  const canonical = parseMoneyInput(text) ?? text.trim();
  return zAdsBudget.safeParse(canonical).success ? canonical : null;
};
const httpsOk = (text: string): boolean => {
  try {
    return new URL(text.trim()).protocol === 'https:' && text.trim().length <= 2000;
  } catch {
    return false;
  }
};

function relevantCaps(caps: readonly AdsCapView[], adAccountId: string | null): AdsCapView[] {
  return caps.filter((c) => c.scope === 'org' || (c.scope === 'account' && adAccountId !== null && c.adAccountId === adAccountId));
}

export function BoostPanel({
  slug,
  post,
  options,
  canManage,
  prefill,
  accountId: startAccountId,
  initialProposalId = null,
  suggestedBy = false,
  onClose,
}: {
  slug: string;
  post: BoostPost;
  options: AdsBoostOptions;
  canManage: boolean;
  // What the form starts with, when something (the AI coworker's suggestion) chose it; else the defaults for the post.
  prefill?: Partial<BoostDefaults>;
  // The ad account to start with: the one a draft being continued belongs to (else the first).
  accountId?: string;
  // A pending boost proposal opened directly from the post card (including Uy's autoboost proposals, #8207).
  initialProposalId?: string | null | undefined;
  // Whether the AI coworker suggested this post, so the panel says so.
  suggestedBy?: boolean;
  onClose: () => void;
}) {
  const t = useTranslations('ads');
  const tInbox = useTranslations('inboxDetail');
  const root = useTranslations();
  const f = useFormat();
  const accounts = options.accounts;
  const [accountId, setAccountId] = useState(accounts.find((a) => a.id === startAccountId)?.id ?? accounts[0]?.id ?? '');
  const account = accounts.find((a) => a.id === accountId) ?? accounts[0];
  const currency = account?.currency ?? 'VND';
  const start = { ...boostDefaults(post, currency), ...prefill };
  const copy = boostCopy(post);
  const ownPage = boostPage(post, options.pages);
  const goals = boostGoals(post);
  const [goal, setGoal] = useState<AdsBoostGoal>(goals.includes(start.goal) ? start.goal : (goals[0] ?? 'messages'));
  const [budget, setBudget] = useState(start.budget);
  const [days, setDays] = useState<number>(start.days);
  const [audience, setAudience] = useState<AdsBoostAudience>(start.audience);
  const [pageId, setPageId] = useState(ownPage ?? options.pages[0]?.id ?? '');
  const [headline, setHeadline] = useState(copy.headline);
  const [primaryText, setPrimaryText] = useState(copy.primaryText);
  const [link, setLink] = useState(boostLink(post) ?? '');
  const [attempted, setAttempted] = useState(false);
  const [result, setResult] = useState<AdsBoostDrafted | null>(null);
  const [proposalId, setProposalId] = useState<string | null>(initialProposalId);
  const [approvedInline, setApprovedInline] = useState(false);
  const draftAttempt = useRef<KeyHolder | null>(null);
  const sendAttempt = useRef<KeyHolder | null>(null);
  const approveAttempt = useRef<KeyHolder | null>(null);
  const inlineApprovalRef = useRef<HTMLDivElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const focusedProposalId = useRef<string | null>(null);

  const needsLink = goal !== 'messages';
  const problems = {
    budget: budgetOk(budget) === null,
    link: needsLink && !httpsOk(link),
    page: pageId === '',
    text: headline.trim() === '' || primaryText.trim() === '',
  };

  // Authoritative server approval state for the waiting proposal (same queries as ProposalDetail).
  const detail = useQuery({
    ...orpc.inbox.get.queryOptions({ input: { id: proposalId ?? '' } }),
    enabled: proposalId !== null && canManage,
  });
  const adsView = useQuery({
    ...orpc.ads.proposal.queryOptions({ input: { id: proposalId ?? '' } }),
    enabled: proposalId !== null && canManage,
  });
  const writeState = useQuery({
    ...orpc.ads.writeState.queryOptions(),
    enabled: proposalId !== null && canManage,
  });

  const item = detail.data ?? null;
  const adsLaunch = adsView.data?.change?.change === 'campaign_launch' ? adsView.data.change : null;
  const adsHeldOnly = adsLaunch !== null && adsView.data?.canLaunch === false;
  const pending = item?.status === 'pending' && !approvedInline;
  const eligible = canManage && pending && item.canApprove;

  const draft = useMutation(
    orpc.ads.draftBoost.mutationOptions({
      onSuccess: async (made) => {
        draftAttempt.current = null;
        setResult(made);
        setProposalId(made.draft.pendingProposalId);
        await refreshBoosts();
      },
    }),
  );
  const send = useMutation(
    orpc.ads.requestChange.mutationOptions({
      onSuccess: async ({ proposalId: id }) => {
        sendAttempt.current = null;
        setApprovedInline(false);
        setProposalId(id);
        await refreshBoosts();
        toast(t('boost.sent'));
      },
    }),
  );
  const approve = useMutation(
    orpc.inbox.approve.mutationOptions({
      onError: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.inbox.get.key() });
      },
      onSuccess: async () => {
        approveAttempt.current = null;
        setApprovedInline(true);
        await Promise.all([
          refreshBoosts(),
          queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.inbox.get.key() }),
        ]);
        toast(
          adsLaunch
            ? tInbox(adsHeldOnly ? 'approvedCampaignHeldToast' : 'approvedCampaignToast', {
                name: visibleBidi(adsLaunch.plan.name),
                amount: f.money(adsLaunch.amount, adsLaunch.currency),
                from: f.date(adsLaunch.plan.startOn),
              })
            : tInbox('approvedAdsToast'),
          'success',
        );
      },
    }),
  );

  const stepUp = isStepUpRequired(approve.error);
  const askedStepUp = useRef(false);
  useEffect(() => {
    if (stepUp) askedStepUp.current = true;
    else if (!approve.isPending && askedStepUp.current) {
      askedStepUp.current = false;
      approveRef.current?.focus();
    }
  }, [stepUp, approve.isPending]);

  // Move focus cleanly to the inline approval card once it mounts for an eligible approver (#8207 a11y).
  useEffect(() => {
    if (!proposalId || !canManage || focusedProposalId.current === proposalId) return;
    if (detail.data) {
      focusedProposalId.current = proposalId;
      inlineApprovalRef.current?.focus();
    }
  }, [proposalId, canManage, detail.data]);

  const submitApproval = () => {
    if (!proposalId || !item || !item.canApprove || item.status !== 'pending' || !adsLaunch) return;
    approveAttempt.current = keyFor(approveAttempt.current, `${proposalId}:${item.revision}`);
    approve.mutate({ id: proposalId, revision: item.revision, idempotencyKey: approveAttempt.current.key });
  };
  // Pin the exact variables (including revision and idempotencyKey) across step-up MFA so a concurrent edit fails closed with STALE_REVISION.
  const retryApproval = () => {
    if (approve.variables) approve.mutate(approve.variables);
  };

  const onMake = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = event.currentTarget;
    setAttempted(true);
    if (account === undefined || Object.values(problems).some(Boolean)) {
      // The fields marked invalid are painted on the next render; the first takes the focus after it.
      requestAnimationFrame(() => focusFirstInvalid(target));
      return;
    }
    const body = {
      adAccountId: account.id,
      postId: post.id,
      goal,
      budget: budgetOk(budget) as string,
      days,
      audience,
      creative: { headline: headline.trim(), primaryText: primaryText.trim() },
      linkUrl: needsLink ? link.trim() : null,
      pageConnectionId: pageId,
    };
    // A retry of the same form after a lost answer is the same request; a changed form is another.
    draftAttempt.current = keyFor(draftAttempt.current, JSON.stringify(body));
    draft.mutate({ ...body, idempotencyKey: draftAttempt.current.key });
  };

  const onSend = () => {
    if (!result) return;
    sendAttempt.current = keyFor(sendAttempt.current, `${result.draft.id}:${result.draft.revision}`);
    send.mutate({ change: 'campaign_launch', draftId: result.draft.id, idempotencyKey: sendAttempt.current.key });
  };

  // Inline approval view: once the boost request has been recorded (or opened from a post with a pending boost proposal),
  // an eligible approver approves it right here with the same shared card and step-up as in the Inbox; a non-approver
  // member (or a requester held back by four-eyes) sees the waiting notice and link to the Inbox.
  if (proposalId !== null) {
    const caps = writeState.data ? relevantCaps(writeState.data.caps, adsLaunch?.adAccountId ?? result?.draft.adAccountId ?? null) : [];
    const approveReady = eligible && adsLaunch !== null && !approve.isPending;
    const isApproved = approvedInline || item?.status === 'executed';
    const approveLabel = adsLaunch
      ? t(adsHeldOnly ? 'boost.approveSpendHeldOnly' : 'boost.approveSpend', { amount: f.money(adsLaunch.amount, adsLaunch.currency) })
      : tInbox('approveAds');

    return (
      <>
        <FormPanel
          title={isApproved ? t('boost.approvedTitle') : eligible ? t('boost.approveTitle') : t('boost.resultTitle')}
          description={isApproved ? t('boost.approvedNote') : eligible ? t('boost.approveHint') : t('boost.resultHint')}
          onClose={onClose}
          busy={approve.isPending || stepUp}
          footer={
            <>
              <Button type="button" variant={eligible ? 'outline' : 'default'} className="min-h-11" onClick={onClose} disabled={approve.isPending}>
                {t('boost.close')}
              </Button>
              {eligible && (
                <Button
                  ref={approveRef}
                  type="button"
                  className="min-h-11"
                  loading={approve.isPending}
                  disabled={!approveReady}
                  onClick={submitApproval}
                  data-testid="boost-inline-approve"
                >
                  {approve.isPending ? t('boost.approving') : approveLabel}
                </Button>
              )}
            </>
          }
        >
          <div
            ref={inlineApprovalRef}
            tabIndex={-1}
            aria-label={t('boost.approveRegion')}
            className="space-y-4 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="boost-inline-approval"
          >
            {canManage ? (
              <>
                {detail.isLoading ? (
                  <CardSkeleton />
                ) : detail.error ? (
                  <ErrorText>{errorMessage(detail.error)}</ErrorText>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      {item && <p className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{visibleBidi(item.title)}</p>}
                      <Badge variant={isApproved ? 'success' : 'warning'}>
                        {isApproved ? tInbox('status.approved') : item && !pending ? tInbox(`status.${item.status}`) : t('boost.state.waiting_approval')}
                      </Badge>
                    </div>
                    {pending && item && !item.canApprove && item.approveReason === 'four_eyes' && (
                      <Alert role="status" data-testid="boost-waiting">
                        <span>{tInbox('adsFourEyes')} </span>
                        <Link to="/o/$slug/inbox/$id" params={{ slug, id: proposalId }} className="inline-flex min-h-11 items-center text-link hover:underline">
                          {t('boost.viewInbox')}
                        </Link>
                      </Alert>
                    )}
                    {pending && item && !item.canApprove && item.approveReason !== 'four_eyes' && (
                      <Alert role="status" data-testid="boost-waiting">
                        <span>{t('boost.waitingNote')} </span>
                        <Link to="/o/$slug/inbox/$id" params={{ slug, id: proposalId }} className="inline-flex min-h-11 items-center text-link hover:underline">
                          {t('boost.viewInbox')}
                        </Link>
                      </Alert>
                    )}
                    <AdsProposalCard id={proposalId} title={item?.title ?? result?.draft.plan.name ?? ''} slug={slug} />
                    {writeState.data && (
                      <Card className="block space-y-1.5 p-3" data-testid="boost-spend-caps">
                        <p className="text-xs font-medium text-muted-foreground">{t('boost.spendCapTitle')}</p>
                        {caps.length === 0 ? (
                          <p className="text-xs text-subtle-foreground">{t('boost.spendCapNone')}</p>
                        ) : (
                          <ul className="space-y-1 text-xs text-foreground">
                            {caps.map((cap) => {
                              const period = cap.period === 'daily' ? t('write.capDaily') : t('write.capMonthly');
                              const amount = f.money(cap.amount, cap.currency);
                              return (
                                <li key={`${cap.scope}:${cap.adAccountId ?? 'org'}:${cap.period}`}>
                                  {cap.scope === 'org' ? t('boost.spendCapOrg', { period, amount }) : t('boost.spendCapAccount', { period, amount })}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </Card>
                    )}
                    {approve.error && !stepUp && <ErrorText>{errorMessage(approve.error)}</ErrorText>}
                    <div className="flex flex-wrap items-center gap-3 text-sm">
                      <Link to="/o/$slug/inbox/$id" params={{ slug, id: proposalId }} className="inline-flex min-h-11 items-center text-link hover:underline">
                        {t('boost.viewInbox')}
                      </Link>
                    </div>
                  </>
                )}
              </>
            ) : (
              <Alert role="status" data-testid="boost-waiting">
                <span>{t('boost.waitingNote')} </span>
                <Link to="/o/$slug/inbox/$id" params={{ slug, id: proposalId }} className="inline-flex min-h-11 items-center text-link hover:underline">
                  {t('boost.viewInbox')}
                </Link>
              </Alert>
            )}
          </div>
        </FormPanel>
        <StepUpDialog
          open={stepUp}
          action={tInbox('stepUpApproveAds')}
          onVerified={retryApproval}
          onCancel={() => approve.reset()}
          returnFocus={() => approveRef.current}
        />
      </>
    );
  }

  if (result) {
    const d = result.draft;
    const errors = d.issues.filter((i) => i.severity === 'error');
    const warnings = d.issues.filter((i) => i.severity === 'warning');
    const daily = d.plan.dailyBudget ?? null;
    return (
      <FormPanel
        title={t('boost.resultTitle')}
        description={t('boost.resultHint')}
        onClose={onClose}
        busy={send.isPending}
        footer={
          <>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setResult(null)} disabled={send.isPending}>
              {t('boost.back')}
            </Button>
            {canManage && (
              <Button type="button" className="min-h-11" onClick={onSend} disabled={errors.length > 0 || send.isPending || d.currency === null} data-testid="boost-send">
                {send.isPending ? t('boost.sending') : t('boost.send')}
              </Button>
            )}
            <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
              {t('boost.close')}
            </Button>
          </>
        }
      >
        <div className="space-y-4" data-testid="boost-result">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{d.plan.name}</p>
            <Badge variant="outline">{t('boost.state.draft')}</Badge>
          </div>
          {d.maxSpend !== null && d.currency !== null && d.days !== null && daily !== null ? (
            <p className="text-sm text-foreground" data-testid="boost-max-spend">
              {t('boost.maxSpend', { amount: f.money(d.maxSpend, d.currency), days: d.days, daily: f.money(daily, d.currency) })}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">{t('boost.noStart')}</p>
          )}
          {d.plan.startOn && d.plan.endOn && <p className="text-xs text-muted-foreground">{t('boost.starts', { start: f.date(d.plan.startOn), end: f.date(d.plan.endOn) })}</p>}
          {errors.length > 0 && (
            <Alert variant="destructive" className="border-destructive/30 bg-destructive/10" data-testid="boost-issues">
              <p className="font-medium">{t('boost.issuesTitle')}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
                {errors.map((issue, i) => (
                  <li key={`${issue.code}:${i}`}>{issueText(issue, root, f.date)}</li>
                ))}
              </ul>
            </Alert>
          )}
          {warnings.length > 0 && (
            <Alert data-testid="boost-warnings">
              <p className="font-medium">{t('boost.warningsTitle')}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
                {warnings.map((issue, i) => (
                  <li key={`${issue.code}:${i}`}>{issueText(issue, root, f.date)}</li>
                ))}
              </ul>
            </Alert>
          )}
          {!canManage && <p className="text-sm text-muted-foreground">{t('boost.memberNote')}</p>}
          {send.error && <ErrorText>{errorMessage(send.error)}</ErrorText>}
        </div>
      </FormPanel>
    );
  }

  return (
    <FormPanel
      title={t('boost.panelTitle')}
      description={t('boost.panelHint')}
      onClose={onClose}
      busy={draft.isPending}
      onSubmit={onMake}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose} disabled={draft.isPending}>
            {t('boost.close')}
          </Button>
          <Button type="submit" disabled={draft.isPending || account === undefined} data-testid="boost-make">
            {draft.isPending ? t('boost.making') : t('boost.makeDraft')}
          </Button>
        </>
      }
    >
      <div className="space-y-4" data-testid="boost-form">
        {suggestedBy && <CoworkerAttribution coworker="marketing" badgeLabel={t('boost.suggestedBy')} showRole={false} />}
        {accounts.length > 1 && (
          <Field label={t('boost.account')}>
            {(control) => (
              <NativeSelect {...control} className="w-full" value={account?.id ?? ''} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.map((a) => (
                  <NativeSelectOption key={a.id} value={a.id}>
                    {a.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
        <Field label={t('boost.goal')} hint={goalHintText(goal, root)}>
          {(control) => (
            <NativeSelect {...control} className="w-full" value={goal} onChange={(e) => setGoal(e.target.value as AdsBoostGoal)}>
              {goals.map((g) => (
                <NativeSelectOption key={g} value={g}>
                  {goalText(g, root)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t('boost.budget')} hint={t('boost.budgetHint', { currency })} error={attempted && problems.budget ? t('boost.budgetFormat') : undefined}>
          {(control) => <Input {...control} inputMode="decimal" autoComplete="off" value={budget} onChange={(e) => setBudget(e.target.value)} aria-invalid={attempted && problems.budget ? true : undefined} />}
        </Field>
        <Field label={t('boost.days')}>
          {(control) => (
            <NativeSelect {...control} className="w-full" value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
              {BOOST_DAYS.map((n) => (
                <NativeSelectOption key={n} value={String(n)}>
                  {t('boost.daysOption', { days: n })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t('boost.audience')}>
          {(control) => (
            <NativeSelect {...control} className="w-full" value={audience} onChange={(e) => setAudience(e.target.value as AdsBoostAudience)}>
              {BOOST_AUDIENCES.map((a) => (
                <NativeSelectOption key={a} value={a}>
                  {audienceText(a, root)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
        {ownPage !== null ? (
          <p className="text-xs text-muted-foreground">{t('boost.pageOwn', { name: options.pages.find((p) => p.id === ownPage)?.name ?? '' })}</p>
        ) : options.pages.length === 0 ? (
          <Alert role="status">{t('boost.pageNone')}</Alert>
        ) : (
          <Field label={t('boost.page')} error={attempted && problems.page ? t('boost.pageNeeded') : undefined}>
            {(control) => (
              <NativeSelect {...control} className="w-full" value={pageId} onChange={(e) => setPageId(e.target.value)} aria-invalid={attempted && problems.page ? true : undefined}>
                {options.pages.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
        <Field label={t('boost.headline')} error={attempted && problems.text && headline.trim() === '' ? t('boost.textNeeded') : undefined}>
          {(control) => <Input {...control} maxLength={ADS_BOOST_LIMITS.headlineMax} value={headline} onChange={(e) => setHeadline(e.target.value)} aria-invalid={attempted && headline.trim() === '' ? true : undefined} />}
        </Field>
        <Field label={t('boost.primaryText')} hint={t('boost.textHint')} error={attempted && problems.text && primaryText.trim() === '' ? t('boost.textNeeded') : undefined}>
          {(control) => <Textarea {...control} rows={4} maxLength={ADS_BOOST_LIMITS.primaryTextMax} value={primaryText} onChange={(e) => setPrimaryText(e.target.value)} aria-invalid={attempted && primaryText.trim() === '' ? true : undefined} />}
        </Field>
        {needsLink && (
          <Field label={t('boost.link')} error={attempted && problems.link ? (link.trim() === '' ? t('boost.linkNeeded') : t('boost.linkFormat')) : undefined}>
            {(control) => <Input {...control} type="url" inputMode="url" value={link} onChange={(e) => setLink(e.target.value)} aria-invalid={attempted && problems.link ? true : undefined} />}
          </Field>
        )}
        {draft.error && <ErrorText>{errorMessage(draft.error)}</ErrorText>}
      </div>
    </FormPanel>
  );
}
