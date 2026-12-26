// SPDX-License-Identifier: AGPL-3.0-only
// Hot Leads priority queue, Vietnamese SME scoring rules editor, and Dy follow-up draft / task workflow (#13109, Wave J2).
// Works 100% with AI off using deterministic 0..100 scoring, recency decay, and paginated indexed reads.
// Dy is strictly an operational coworker (never a chatbot, zero "Hỏi Dy" UI, zero auto-send).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  LEAD_SCORE_DECAY_DAYS_MAX,
  LEAD_SCORE_DECAY_DAYS_MIN,
  LEAD_SCORE_QUEUE_LIMIT_DEFAULT,
  LEAD_SCORE_RULE_POINTS_MAX,
  LEAD_SCORE_RULE_POINTS_MIN,
  type HotLeadQueueItem,
  type LeadScoreRuleItem,
  type LeadScoreSignalType,
  type LeadScoreSuggestFollowupResult,
  type LeadScoreTier,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { LeadScorePill } from './lead-score-pill.tsx';
import { DataTable, Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';

type TierFilter = 'all' | LeadScoreTier;

interface RuleDraftRow {
  signalType: LeadScoreSignalType;
  points: string;
  decayDays: string;
  active: boolean;
}

export function HotLeadsQueue({
  slug,
  canEdit,
  canManage,
}: {
  slug: string;
  canEdit: boolean;
  canManage: boolean;
}) {
  const t = useTranslations('leadScoring');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const localeCode = locale.startsWith('en') ? 'en' : 'vi';

  const [tierFilter, setTierFilter] = useState<TierFilter>('all');
  const [surgingOnly, setSurgingOnly] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const search = useDebounced(searchInput.trim(), 300);
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState('');
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const pageSize = LEAD_SCORE_QUEUE_LIMIT_DEFAULT;

  // Rules editor modal state
  const [rulesOpen, setRulesOpen] = useState(false);
  const [ruleDrafts, setRuleDrafts] = useState<RuleDraftRow[]>([]);
  const [rulesError, setRulesError] = useState<string | null>(null);
  const rulesInitializedRef = useRef(false);

  // Dy follow-up brief + approval-gated draft & task modal state
  const [followupTarget, setFollowupTarget] = useState<HotLeadQueueItem | null>(null);
  const [followupResult, setFollowupResult] = useState<LeadScoreSuggestFollowupResult | null>(null);
  const [draftSubject, setDraftSubject] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDueOn, setTaskDueOn] = useState('');
  const [followupError, setFollowupError] = useState<string | null>(null);
  const followupReqRef = useRef(0);

  const searchId = useId();
  const subjectId = useId();
  const bodyId = useId();
  const taskTitleId = useId();
  const taskDueId = useId();

  const queueQuery = useQuery(
    orpc.crm.leadScoring.queueList.queryOptions({
      input: {
        tier: tierFilter,
        surgingOnly,
        ...(search ? { search } : {}),
        limit: pageSize,
        offset,
      },
    }),
  );

  const rulesQuery = useQuery({
    ...orpc.crm.leadScoring.rulesList.queryOptions({ input: {} }),
    enabled: rulesOpen,
  });

  useEffect(() => {
    if (!rulesOpen) {
      rulesInitializedRef.current = false;
      return;
    }
    if (!rulesQuery.data || rulesInitializedRef.current) return;
    rulesInitializedRef.current = true;
    setRuleDrafts(
      rulesQuery.data.rules.map((r: LeadScoreRuleItem) => ({
        signalType: r.signalType,
        points: String(r.points),
        decayDays: String(r.decayDays),
        active: r.active,
      })),
    );
    setRulesError(null);
  }, [rulesOpen, rulesQuery.data]);

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.leadScoring.queueList.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.leadScoring.rulesList.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.leadScoring.partyGet.key() });
  };

  const recomputeMutation = useMutation({
    mutationFn: () => client.crm.leadScoring.recompute({}),
    onSuccess: (res) => {
      setNotice(
        t('recomputeSuccess', {
          count: String(res.recomputed),
          hot: String(res.hotCount),
        }),
      );
      invalidateAll();
      noticeRef.current?.focus();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const saveRulesMutation = useMutation({
    mutationFn: (payload: Array<{ signalType: LeadScoreSignalType; points: number; decayDays: number; active: boolean }>) =>
      client.crm.leadScoring.rulesSave({ rules: payload }),
    onSuccess: (res) => {
      setRulesOpen(false);
      setRulesError(null);
      setNotice(t('rulesSavedNotice', { count: String(res.recomputed) }));
      invalidateAll();
      noticeRef.current?.focus();
    },
    onError: (err) => setRulesError(errorMessage(err)),
  });

  const resetRulesMutation = useMutation({
    mutationFn: () => client.crm.leadScoring.rulesReset({}),
    onSuccess: (res) => {
      setRulesOpen(false);
      setRulesError(null);
      setNotice(t('rulesResetNotice', { count: String(res.recomputed) }));
      invalidateAll();
      noticeRef.current?.focus();
    },
    onError: (err) => setRulesError(errorMessage(err)),
  });

  const suggestMutation = useMutation({
    mutationFn: (vars: { requestId: number; partyId: string }) =>
      client.crm.leadScoring.suggestFollowup({
        partyId: vars.partyId,
        locale: localeCode,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== followupReqRef.current) return;
      setFollowupResult(res);
      setDraftSubject(res.draftSubject);
      setDraftBody(res.draftBody);
      setTaskTitle(res.suggestedTaskTitle);
      setFollowupError(null);
    },
    onError: (err, vars) => {
      if (vars.requestId !== followupReqRef.current) return;
      setFollowupError(errorMessage(err));
    },
  });

  const createTaskMutation = useMutation({
    mutationFn: () => {
      if (!followupTarget) throw new Error('No lead selected');
      return client.crm.leadScoring.createFollowupTask({
        partyId: followupTarget.partyId,
        ...(followupTarget.latestDealId ? { dealId: followupTarget.latestDealId } : {}),
        title: taskTitle.trim(),
        ...(taskDueOn.trim() ? { dueOn: taskDueOn.trim() } : {}),
        notes: followupResult?.whyHotBrief,
      });
    },
    onSuccess: () => {
      const targetName = followupTarget?.partyName ?? '';
      setFollowupTarget(null);
      setFollowupResult(null);
      setNotice(t('taskCreatedNotice', { name: targetName }));
      void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.byParty.key() });
      noticeRef.current?.focus();
    },
    onError: (err) => setFollowupError(errorMessage(err)),
  });

  const openFollowupModal = (item: HotLeadQueueItem) => {
    const reqId = followupReqRef.current + 1;
    followupReqRef.current = reqId;
    setFollowupTarget(item);
    setFollowupResult(null);
    setDraftSubject('');
    setDraftBody('');
    setTaskTitle('');
    setTaskDueOn('');
    setFollowupError(null);
    createTaskMutation.reset();
    suggestMutation.reset();
    suggestMutation.mutate({ requestId: reqId, partyId: item.partyId });
  };

  const handleSaveRules = (e: FormEvent) => {
    e.preventDefault();
    const parsed: Array<{ signalType: LeadScoreSignalType; points: number; decayDays: number; active: boolean }> = [];
    for (const row of ruleDrafts) {
      const pts = Number.parseInt(row.points, 10);
      const days = Number.parseInt(row.decayDays, 10);
      if (
        !Number.isInteger(pts) ||
        pts < LEAD_SCORE_RULE_POINTS_MIN ||
        pts > LEAD_SCORE_RULE_POINTS_MAX
      ) {
        setRulesError(
          t('rulesInvalidPoints', {
            min: String(LEAD_SCORE_RULE_POINTS_MIN),
            max: String(LEAD_SCORE_RULE_POINTS_MAX),
          }),
        );
        return;
      }
      if (
        !Number.isInteger(days) ||
        days < LEAD_SCORE_DECAY_DAYS_MIN ||
        days > LEAD_SCORE_DECAY_DAYS_MAX
      ) {
        setRulesError(
          t('rulesInvalidDecay', {
            min: String(LEAD_SCORE_DECAY_DAYS_MIN),
            max: String(LEAD_SCORE_DECAY_DAYS_MAX),
          }),
        );
        return;
      }
      parsed.push({
        signalType: row.signalType,
        points: pts,
        decayDays: days,
        active: row.active,
      });
    }
    setRulesError(null);
    saveRulesMutation.mutate(parsed);
  };

  const handleCopyDraft = async () => {
    const text = draftSubject.trim() ? `${draftSubject.trim()}\n\n${draftBody.trim()}` : draftBody.trim();
    if (!text) return;
    if (!navigator.clipboard) {
      toast(t('copyFailedToast'), 'error');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast(t('copiedToast'), 'success');
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const counts = queueQuery.data?.counts ?? { all: 0, hot: 0, warm: 0, cold: 0, surging: 0 };
  const items = queueQuery.data?.items ?? [];
  const total = queueQuery.data?.total ?? 0;
  const currentPage = Math.floor(offset / pageSize) + 1;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  useEffect(() => {
    if (!queueQuery.data || offset === 0) return;
    if (offset >= total) {
      const next = total > 0 ? Math.floor((total - 1) / pageSize) * pageSize : 0;
      setOffset(next);
    }
  }, [queueQuery.data, offset, total, pageSize]);

  return (
    <section className="space-y-4" aria-labelledby="hot-leads-queue-title" data-testid="hot-leads-queue">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 id="hot-leads-queue-title" className="text-base font-semibold text-foreground">
            {t('queueTitle')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('queueSubtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => setRulesOpen(true)}
            data-testid="hot-leads-rules-btn"
          >
            {canManage ? t('configureRules') : t('viewRules')}
          </Button>
          {canManage && (
            <Button
              type="button"
              variant="default"
              size="sm"
              className={PHONE_TARGET}
              loading={recomputeMutation.isPending}
              onClick={() => recomputeMutation.mutate()}
              data-testid="hot-leads-recompute-btn"
            >
              {t('recomputeAll')}
            </Button>
          )}
        </div>
      </div>

      <Card className="space-y-3 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('tierFilterLabel')}>
            {(
              [
                ['all', counts.all],
                ['hot', counts.hot],
                ['warm', counts.warm],
                ['cold', counts.cold],
              ] as const
            ).map(([tier, count]) => (
              <Button
                key={tier}
                type="button"
                size="sm"
                variant={tierFilter === tier ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={tierFilter === tier}
                onClick={() => {
                  setTierFilter(tier);
                  setOffset(0);
                }}
                data-testid={`hot-leads-filter-${tier}`}
              >
                {t(`filter.${tier}`, { count: String(count) })}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              variant={surgingOnly ? 'default' : 'outline'}
              className={PHONE_TARGET}
              aria-pressed={surgingOnly}
              onClick={() => {
                setSurgingOnly((prev) => !prev);
                setOffset(0);
              }}
              data-testid="hot-leads-filter-surging"
            >
              {t('filter.surging', { count: String(counts.surging) })}
            </Button>
          </div>
          <div className="w-full sm:w-64">
            <Label htmlFor={searchId} className="sr-only">
              {t('searchLabel')}
            </Label>
            <Input
              id={searchId}
              type="search"
              value={searchInput}
              onChange={(e) => {
                setSearchInput(e.target.value);
                setOffset(0);
              }}
              placeholder={t('searchPlaceholder')}
              className={PHONE_TARGET}
              data-testid="hot-leads-search-input"
            />
          </div>
        </div>
      </Card>

      <p
        ref={noticeRef}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        className="text-sm text-muted-foreground outline-none"
        data-testid="hot-leads-notice"
      >
        {notice}
      </p>

      {queueQuery.isError ? (
        <LoadError
          error={queueQuery.error}
          refetch={() => void queueQuery.refetch()}
          isFetching={queueQuery.isFetching}
        />
      ) : queueQuery.isPending ? (
        <TableSkeleton rows={5} columns={5} />
      ) : items.length === 0 ? (
        <Empty
          title={t('emptyTitle')}
          hint={t('emptyHint')}
          action={
            canManage ? (
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                loading={recomputeMutation.isPending}
                onClick={() => recomputeMutation.mutate()}
              >
                {t('recomputeAll')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <DataTable
            head={[
              t('colLead'),
              t('colScore'),
              t('colFactors'),
              t('colContext'),
              t('colActions'),
            ]}
            stacked
            scrollFade
          >
            {items.map((item) => {
              const contactHref =
                item.partyKind === 'organization'
                  ? { to: '/$slug/companies/$companyId' as const, params: { slug, companyId: item.partyId } }
                  : { to: '/$slug/contacts/$contactId' as const, params: { slug, contactId: item.partyId } };
              return (
                <TableRow key={item.partyId} data-testid={`hot-lead-row-${item.partyId}`}>
                  <TableCell>
                    <div className="space-y-0.5">
                      <Link
                        {...contactHref}
                        className="font-medium text-foreground underline-offset-4 hover:underline"
                      >
                        {item.partyName}
                      </Link>
                      <p className="text-xs text-muted-foreground">
                        {[item.phone, item.email].filter(Boolean).join(' · ') || t('noContactInfo')}
                      </p>
                    </div>
                  </TableCell>
                  <TableCell>
                    <LeadScorePill
                      score={item.score}
                      tier={item.tier}
                      scoreDelta={item.scoreDelta}
                      topFactors={item.topFactors}
                      testId={`hot-lead-pill-${item.partyId}`}
                    />
                  </TableCell>
                  <TableCell>
                    {item.topFactors.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {item.topFactors.slice(0, 3).map((factor) => (
                          <Badge key={factor.signalType} variant="outline" className="text-xs tabular-nums">
                            {t(`signals.${factor.signalType}`)}{' '}
                            {factor.points >= 0 ? `+${factor.points}` : String(factor.points)}
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">{t('noSignalsYet')}</span>
                    )}
                    {item.lastSignalAt && (
                      <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                        {t('lastSignalAt', { date: formatDate(item.lastSignalAt, localeCode) })}
                      </p>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="space-y-1 text-xs">
                      {item.latestDealTitle ? (
                        <p className="truncate font-medium text-foreground">
                          {t('openDealsSummary', {
                            title: item.latestDealTitle,
                            count: String(item.openDealCount),
                          })}
                        </p>
                      ) : (
                        <p className="text-muted-foreground">{t('noOpenDeal')}</p>
                      )}
                      {item.latestConversationId && (
                        <Link
                          to="/$slug/social/inbox"
                          params={{ slug }}
                          search={{ c: item.latestConversationId }}
                          className="inline-block text-primary underline-offset-4 hover:underline"
                        >
                          {t('openInboxThread')}
                        </Link>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => openFollowupModal(item)}
                          data-testid={`hot-lead-followup-btn-${item.partyId}`}
                        >
                          {t('draftFollowupAction')}
                        </Button>
                      )}
                      <Link
                        {...contactHref}
                        className={buttonVariants({ variant: 'ghost', size: 'sm', className: PHONE_TARGET })}
                      >
                        {t('openContact')}
                      </Link>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </DataTable>

          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="text-muted-foreground tabular-nums">
                {t('paginationStatus', {
                  page: String(currentPage),
                  totalPages: String(totalPages),
                  total: String(total),
                })}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  disabled={offset === 0}
                  onClick={() => setOffset((prev) => Math.max(0, prev - pageSize))}
                  data-testid="hot-leads-prev-page"
                >
                  {t('prevPage')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  disabled={!queueQuery.data?.hasMore}
                  onClick={() => setOffset((prev) => prev + pageSize)}
                  data-testid="hot-leads-next-page"
                >
                  {t('nextPage')}
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Rules Editor Dialog */}
      <Dialog open={rulesOpen} onOpenChange={setRulesOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl" closeLabel={tCommon('close')} data-testid="lead-scoring-rules-dialog">
          <form onSubmit={handleSaveRules} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{t('rulesDialogTitle')}</DialogTitle>
              <DialogDescription>{t('rulesDialogDesc')}</DialogDescription>
            </DialogHeader>

            {rulesQuery.isPending ? (
              <p className="text-sm text-muted-foreground">{t('loading')}</p>
            ) : rulesQuery.isError ? (
              <ErrorText>{errorMessage(rulesQuery.error)}</ErrorText>
            ) : (
              <div className="space-y-2.5">
                {ruleDrafts.map((row, idx) => {
                  const ptsId = `rule-pts-${row.signalType}`;
                  const decayId = `rule-decay-${row.signalType}`;
                  const activeId = `rule-active-${row.signalType}`;
                  return (
                    <div
                      key={row.signalType}
                      className="grid items-center gap-2 rounded-lg border border-border p-2.5 sm:grid-cols-[1fr_5.5rem_6rem_auto]"
                      data-testid={`lead-score-rule-row-${row.signalType}`}
                    >
                      <div className="space-y-0.5">
                        <p className="text-sm font-medium text-foreground">{t(`signals.${row.signalType}`)}</p>
                        <p className="text-xs text-muted-foreground">{t(`signalHints.${row.signalType}`)}</p>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={ptsId} className="text-xs text-muted-foreground">
                          {t('pointsLabel')}
                        </Label>
                        <Input
                          id={ptsId}
                          type="number"
                          min={LEAD_SCORE_RULE_POINTS_MIN}
                          max={LEAD_SCORE_RULE_POINTS_MAX}
                          disabled={!canManage}
                          value={row.points}
                          className="min-h-11 tabular-nums"
                          onChange={(e) =>
                            setRuleDrafts((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, points: e.target.value } : item)),
                            )
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={decayId} className="text-xs text-muted-foreground">
                          {t('decayDaysLabel')}
                        </Label>
                        <Input
                          id={decayId}
                          type="number"
                          min={LEAD_SCORE_DECAY_DAYS_MIN}
                          max={LEAD_SCORE_DECAY_DAYS_MAX}
                          disabled={!canManage}
                          value={row.decayDays}
                          className="min-h-11 tabular-nums"
                          onChange={(e) =>
                            setRuleDrafts((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, decayDays: e.target.value } : item)),
                            )
                          }
                        />
                      </div>
                      <div className="flex items-center gap-2 pt-4 sm:pt-0">
                        <Checkbox
                          id={activeId}
                          checked={row.active}
                          disabled={!canManage}
                          onCheckedChange={(checked) =>
                            setRuleDrafts((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, active: Boolean(checked) } : item,
                              ),
                            )
                          }
                        />
                        <Label htmlFor={activeId} className="text-xs text-foreground">
                          {t('activeLabel')}
                        </Label>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {rulesError && <ErrorText>{rulesError}</ErrorText>}

            <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
              {canManage ? (
                <Button
                  type="button"
                  variant="ghost"
                  className={PHONE_TARGET}
                  loading={resetRulesMutation.isPending}
                  disabled={saveRulesMutation.isPending}
                  onClick={() => resetRulesMutation.mutate()}
                  data-testid="lead-scoring-rules-reset-btn"
                >
                  {t('resetDefaults')}
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground">{t('adminOnlyRulesHint')}</span>
              )}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => setRulesOpen(false)}
                >
                  {tCommon('close')}
                </Button>
                {canManage && (
                  <Button
                    type="submit"
                    className={PHONE_TARGET}
                    loading={saveRulesMutation.isPending}
                    disabled={resetRulesMutation.isPending}
                    data-testid="lead-scoring-rules-save-btn"
                  >
                    {t('saveAndRecompute')}
                  </Button>
                )}
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dy Operational Follow-up Brief, Draft & Task Approval Dialog */}
      <Dialog
        open={followupTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            followupReqRef.current += 1;
            setFollowupTarget(null);
            setFollowupResult(null);
            setFollowupError(null);
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl" closeLabel={tCommon('close')} data-testid="lead-scoring-followup-dialog">
          <DialogHeader>
            <DialogTitle>
              {followupTarget
                ? t('followupDialogTitle', { name: followupTarget.partyName })
                : t('draftFollowupAction')}
            </DialogTitle>
            <DialogDescription>{t('followupDialogDesc')}</DialogDescription>
          </DialogHeader>

          {suggestMutation.isPending ? (
            <p className="text-sm text-muted-foreground">{t('preparingDraft')}</p>
          ) : followupResult ? (
            <div className="space-y-4">
              <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">{t('whyHotTitle')}</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={followupResult.tainted ? 'proposal' : 'outline'} data-testid="followup-ai-state">
                      {followupResult.ai === 'used'
                        ? t('draftStateAi')
                        : t('draftStateTemplate')}
                    </Badge>
                    <Badge variant="secondary">
                      {t(`recommendedAction.${followupResult.suggestedAction}`)}
                    </Badge>
                  </div>
                </div>
                <p className="text-sm text-foreground" data-testid="followup-why-hot-brief">
                  {followupResult.whyHotBrief}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor={subjectId}>{t('draftSubjectLabel')}</Label>
                <Input
                  id={subjectId}
                  value={draftSubject}
                  onChange={(e) => setDraftSubject(e.target.value)}
                  className={PHONE_TARGET}
                  data-testid="followup-draft-subject"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={bodyId}>{t('draftBodyLabel')}</Label>
                <Textarea
                  id={bodyId}
                  rows={5}
                  value={draftBody}
                  onChange={(e) => setDraftBody(e.target.value)}
                  data-testid="followup-draft-body"
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">{t('approvalNotice')}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => void handleCopyDraft()}
                    data-testid="followup-copy-draft-btn"
                  >
                    {t('copyDraft')}
                  </Button>
                </div>
              </div>

              <div className="space-y-3 border-t border-border pt-3">
                <p className="text-xs font-semibold text-foreground">{t('createTaskSectionTitle')}</p>
                <div className="grid gap-3 sm:grid-cols-[1fr_11rem]">
                  <div className="space-y-1">
                    <Label htmlFor={taskTitleId} className="text-xs text-muted-foreground">
                      {t('taskTitleLabel')}
                    </Label>
                    <Input
                      id={taskTitleId}
                      value={taskTitle}
                      maxLength={200}
                      onChange={(e) => setTaskTitle(e.target.value)}
                      className={PHONE_TARGET}
                      data-testid="followup-task-title"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={taskDueId} className="text-xs text-muted-foreground">
                      {t('taskDueLabel')}
                    </Label>
                    <Input
                      id={taskDueId}
                      type="date"
                      value={taskDueOn}
                      onChange={(e) => setTaskDueOn(e.target.value)}
                      className={PHONE_TARGET}
                      data-testid="followup-task-due"
                    />
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {followupError && <ErrorText>{followupError}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => {
                followupReqRef.current += 1;
                setFollowupTarget(null);
                setFollowupResult(null);
              }}
            >
              {tCommon('close')}
            </Button>
            {followupResult && (
              <Button
                type="button"
                className={PHONE_TARGET}
                disabled={taskTitle.trim().length === 0 || createTaskMutation.isPending}
                loading={createTaskMutation.isPending}
                onClick={() => createTaskMutation.mutate()}
                data-testid="followup-create-task-submit"
              >
                {t('createTaskAction')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
