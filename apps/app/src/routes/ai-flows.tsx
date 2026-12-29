// SPDX-License-Identifier: AGPL-3.0-only
// Ludy AI > Flows (Tự động hóa): cross-app automation workspace, starter templates, Visual Step Builder, Dry-Run preview, and Run History & Step Trace drawer (#13542, Refs #13365).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  FlowCreateInput,
  FlowDryRunResult,
  FlowTemplateView,
  FlowUpdateInput,
  FlowView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { useLegalEntity } from '../components/entity-switcher.tsx';
import {
  FlowBuilderSheet,
  buildEmptyInitialState,
  buildInitialStateFromFlow,
  type BuilderInitialState,
} from '../components/flows/flow-builder-sheet.tsx';
import { FlowDryRunPanel } from '../components/flows/flow-dry-run-panel.tsx';
import { FlowList, type FlowPendingSummary } from '../components/flows/flow-list.tsx';
import { FlowRunsDrawer, type FlowPendingProposalRef } from '../components/flows/flow-runs-drawer.tsx';
import { FlowTemplatesGallery } from '../components/flows/flow-templates.tsx';
import { ErrorText, ListSkeleton, LoadError, PageCanvas, PageHeader } from '../components/ui.tsx';
import { client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { useModulesVersion } from '../lib/org-modules.ts';
import { REVERSAL_KIND } from '../lib/reversal.ts';
import { bulkSelectable } from '../lib/review.ts';
import { toast } from '../lib/toast.ts';

export function AiFlowsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('aiFlowsPage');
  const common = useTranslations('common');
  const locale = useLocale();
  const modulesVersion = useModulesVersion();

  const org = useQuery(orpc.org.get.queryOptions());
  const isAdmin = org.data?.role === 'owner' || org.data?.role === 'admin';
  const legalEntities = useLegalEntity(slug);

  const flowsQuery = useQuery({
    ...orpc.flows.list.queryOptions({ input: { includeArchived: false, limit: 100 } }),
    refetchInterval: 15_000,
  });
  const runsQuery = useQuery({
    ...orpc.flows.runsList.queryOptions({ input: { limit: 60 } }),
    enabled: isAdmin,
    refetchInterval: 15_000,
  });
  const pendingInboxQuery = useQuery({
    ...orpc.inbox.list.queryOptions({ input: { status: 'pending', fromFlowOnly: true } }),
    enabled: isAdmin,
    refetchInterval: 15_000,
  });

  const [tab, setTab] = useState<'flows' | 'templates'>('flows');
  const templatesQuery = useQuery({
    ...orpc.flows.templatesList.queryOptions({ input: {} }),
    enabled: tab === 'templates',
  });
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderInitial, setBuilderInitial] = useState<BuilderInitialState>(() => buildEmptyInitialState());
  const [runsFlow, setRunsFlow] = useState<FlowView | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<FlowView | null>(null);

  const [dryRunTarget, setDryRunTarget] = useState<FlowView | null>(null);
  const [dryRunLoading, setDryRunLoading] = useState(false);
  const [dryRunError, setDryRunError] = useState<unknown>(null);
  const [dryRunResult, setDryRunResult] = useState<FlowDryRunResult | null>(null);
  const dryRunSeqRef = useRef(0);

  const [togglingFlowId, setTogglingFlowId] = useState<string | null>(null);
  const [installingAction, setInstallingAction] = useState<{ key: string; mode: 'install' | 'customize' } | null>(null);
  const installingRef = useRef(false);
  const [loadingCustomizeKey, setLoadingCustomizeKey] = useState<string | null>(null);
  const customizingRef = useRef<string | null>(null);
  const customizeSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeOrgIdRef = useRef<string | null>(org.data?.orgId ?? null);
  activeOrgIdRef.current = org.data?.orgId ?? null;
  const activeSlugRef = useRef<string>(slug);
  activeSlugRef.current = slug;
  // One idempotency key per install request, kept until it succeeds, so a retry after a lost answer cannot add the template twice.
  const installKeysRef = useRef(new Map<string, string>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      customizeSeqRef.current += 1;
      customizingRef.current = null;
    };
  }, []);

  // The server decides which apps a template still needs, so its answer is stale once the org's apps change.
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: orpc.flows.templatesList.key() });
  }, [modulesVersion]);

  function cancelPendingCustomize() {
    customizeSeqRef.current += 1;
    customizingRef.current = null;
    setLoadingCustomizeKey(null);
  }

  function handleTabChange(next: 'flows' | 'templates') {
    cancelPendingCustomize();
    setTab(next);
  }

  const invalidateFlows = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.flows.list.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.flows.templatesList.key() });
    if (isAdmin) {
      await queryClient.invalidateQueries({ queryKey: orpc.flows.runsList.key() });
    }
  };

  const createMutation = useMutation(
    orpc.flows.create.mutationOptions({
      onSuccess: async () => {
        setBuilderOpen(false);
        toast(t('toast.created'));
        await invalidateFlows();
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.flows.update.mutationOptions({
      onSuccess: async () => {
        setBuilderOpen(false);
        toast(t('toast.updated'));
        await invalidateFlows();
      },
    }),
  );

  const archiveMutation = useMutation(
    orpc.flows.archive.mutationOptions({
      onSuccess: async () => {
        setArchiveTarget(null);
        // A kept key would replay the answer of the archived flow instead of adding the template again.
        installKeysRef.current.clear();
        toast(t('toast.archived'));
        await invalidateFlows();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  async function handleToggleStatus(flow: FlowView, enable: boolean) {
    setTogglingFlowId(flow.id);
    try {
      if (enable) {
        await client.flows.enable({ flowId: flow.id, idempotencyKey: crypto.randomUUID() });
        toast(t('toast.enabled'));
      } else {
        await client.flows.pause({ flowId: flow.id, reason: 'manual', idempotencyKey: crypto.randomUUID() });
        toast(t('toast.paused'));
      }
      await invalidateFlows();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setTogglingFlowId(null);
    }
  }

  async function handleCustomizeInstalled(template: FlowTemplateView) {
    // Already added: edit that flow, never a second copy of it.
    const existing = (flowsQuery.data ?? []).find((flow) => template.installedFlowIds.includes(flow.id));
    if (existing) {
      setTab('flows');
      openEditBuilder(existing);
      return;
    }
    if (customizingRef.current !== null) return;
    const seq = ++customizeSeqRef.current;
    customizingRef.current = template.templateKey;
    setLoadingCustomizeKey(template.templateKey);
    try {
      let resolved: FlowView | null = null;
      for (const flowId of template.installedFlowIds) {
        const fetched = await client.flows.get({ flowId });
        if (!mountedRef.current || customizeSeqRef.current !== seq) return;
        if (fetched.status !== 'archived') {
          resolved = fetched;
          break;
        }
      }
      if (!mountedRef.current || customizeSeqRef.current !== seq) return;
      if (!resolved) {
        toast(t('toast.templateFlowUnavailable'), 'error');
        await invalidateFlows().catch(() => undefined);
        return;
      }
      setTab('flows');
      openEditBuilder(resolved);
    } catch (err) {
      if (!mountedRef.current || customizeSeqRef.current !== seq) return;
      toast(errorMessage(err), 'error');
      // The installed list may be stale if the flow was removed or archived elsewhere: refresh both lists.
      await invalidateFlows().catch(() => undefined);
    } finally {
      if (customizeSeqRef.current === seq) {
        customizingRef.current = null;
        if (mountedRef.current) setLoadingCustomizeKey(null);
      }
    }
  }

  async function handleInstallTemplate(template: FlowTemplateView, customize: boolean) {
    if (installingRef.current) return;
    if (customize && template.installedFlowIds.length > 0) {
      await handleCustomizeInstalled(template);
      return;
    }
    if (customizingRef.current !== null) return;
    const installNavSeq = customizeSeqRef.current;
    const capturedEpoch = getCacheEpoch(queryClient);
    const capturedOrgId = activeOrgIdRef.current;
    const capturedSlug = activeSlugRef.current;
    const capturedCurrentOrg = getCurrentOrg();
    const isSameOrg = () =>
      getCacheEpoch(queryClient) === capturedEpoch &&
      activeOrgIdRef.current === capturedOrgId &&
      activeSlugRef.current === capturedSlug &&
      getCurrentOrg() === capturedCurrentOrg;
    installingRef.current = true;
    setInstallingAction({ key: template.templateKey, mode: customize ? 'customize' : 'install' });
    const installLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
    const request = {
      templateKey: template.templateKey,
      name: (installLocale === 'en' ? template.titleEn : template.titleVi).slice(0, 120),
      locale: installLocale,
      enable: !customize && template.readyForOrg,
    };
    const requestKey = JSON.stringify(request);
    const idempotencyKey = installKeysRef.current.get(requestKey) ?? crypto.randomUUID();
    installKeysRef.current.set(requestKey, idempotencyKey);
    try {
      const flow = await client.flows.installTemplate({ ...request, idempotencyKey });
      installKeysRef.current.delete(requestKey);
      if (!isSameOrg()) return;
      if (mountedRef.current) {
        // Mark it as added at once: the refetch below runs only while the gallery is open.
        queryClient.setQueryData(
          orpc.flows.templatesList.queryOptions({ input: {} }).queryKey,
          (cached: FlowTemplateView[] | undefined) =>
            cached?.map((row) =>
              row.templateKey === template.templateKey
                ? {
                    ...row,
                    installedFlowIds: row.installedFlowIds.includes(flow.id)
                      ? row.installedFlowIds
                      : [...row.installedFlowIds, flow.id],
                  }
                : row,
            ),
        );
        const navUnchanged = customizeSeqRef.current === installNavSeq;
        if (navUnchanged) setTab('flows');
        if (flow.status === 'enabled') {
          toast(t('toast.templateEnabled'));
        } else if (request.enable) {
          // Every app is on, yet the server kept a draft: a step has no channel, project or deal stage to act on.
          toast(t('toast.templateNeedsTarget'));
          if (navUnchanged) openEditBuilder(flow);
        } else {
          toast(t('toast.templateDraft'));
          if (customize && navUnchanged) openEditBuilder(flow);
        }
      }
      await invalidateFlows().catch(() => undefined);
    } catch (err) {
      if (!isSameOrg()) return;
      if (mountedRef.current) {
        toast(errorMessage(err), 'error');
      }
      // The answer may be lost and not the install: read again what is there.
      await invalidateFlows().catch(() => undefined);
    } finally {
      installingRef.current = false;
      if (mountedRef.current) setInstallingAction(null);
    }
  }

  async function handleOpenDryRun(flow: FlowView) {
    const seq = ++dryRunSeqRef.current;
    setDryRunTarget(flow);
    setDryRunLoading(true);
    setDryRunError(null);
    setDryRunResult(null);
    try {
      const res = await client.flows.dryRun({ flowId: flow.id, limit: 10 });
      if (dryRunSeqRef.current !== seq) return;
      setDryRunResult(res);
    } catch (err) {
      if (dryRunSeqRef.current !== seq) return;
      setDryRunError(err);
    } finally {
      if (dryRunSeqRef.current === seq) setDryRunLoading(false);
    }
  }

  const pendingByFlow = useMemo(() => {
    const counts = new Map<string, FlowPendingSummary>();
    const refs = new Map<string, FlowPendingProposalRef[]>();
    let totalFlowPending = 0;

    for (const item of pendingInboxQuery.data ?? []) {
      if (!item.sourceFlowId) continue;
      totalFlowPending += 1;
      const isBatch = bulkSelectable(item, REVERSAL_KIND);
      const prev = counts.get(item.sourceFlowId) ?? { total: 0, batchEligible: 0, singleOnly: 0 };
      counts.set(item.sourceFlowId, {
        total: prev.total + 1,
        batchEligible: prev.batchEligible + (isBatch ? 1 : 0),
        singleOnly: prev.singleOnly + (isBatch ? 0 : 1),
      });
      const list = refs.get(item.sourceFlowId) ?? [];
      list.push({ id: item.id, title: item.title, batchEligible: isBatch });
      refs.set(item.sourceFlowId, list);
    }
    return { counts, refs, totalFlowPending };
  }, [pendingInboxQuery.data]);

  const activeCount = useMemo(
    () => (flowsQuery.data ?? []).filter((flow) => flow.status === 'enabled').length,
    [flowsQuery.data],
  );

  function openCreateBuilder() {
    cancelPendingCustomize();
    createMutation.reset();
    updateMutation.reset();
    setBuilderInitial(buildEmptyInitialState());
    setBuilderOpen(true);
  }

  function openEditBuilder(flow: FlowView) {
    cancelPendingCustomize();
    createMutation.reset();
    updateMutation.reset();
    setBuilderInitial(buildInitialStateFromFlow(flow));
    setBuilderOpen(true);
  }

  function handleSaveCreate(input: FlowCreateInput) {
    createMutation.mutate({ ...input, idempotencyKey: crypto.randomUUID() });
  }

  function handleSaveUpdate(input: FlowUpdateInput) {
    updateMutation.mutate({ ...input, idempotencyKey: crypto.randomUUID() });
  }

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        info={t('subtitle')}
        actions={
          isAdmin ? (
            <Button
              size="lg"
              className="min-h-11"
              data-testid="flows-create-btn"
              onClick={openCreateBuilder}
            >
              {t('createFlow')}
            </Button>
          ) : undefined
        }
      />

      <Card padding="sm" className="flex flex-wrap items-center justify-between gap-3" data-testid="flows-guardrail-banner">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="success">{t('guardrails.autoRunShort')}</Badge>
          <Badge variant="proposal">{t('guardrails.proposalOnlyShort')}</Badge>
          <span>{t('guardrails.summaryLine')}</span>
        </div>
        {isAdmin && pendingByFlow.totalFlowPending > 0 && (
          <Link
            to="/$slug/inbox"
            params={{ slug }}
            search={{ flow: 'any' }}
            className="inline-flex min-h-11 items-center rounded-sm text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
            data-testid="flows-open-inbox-link"
          >
            {t('list.allPendingProposalsLink', { count: pendingByFlow.totalFlowPending })}
          </Link>
        )}
      </Card>

      {!org.isPending && !isAdmin && (
        <div
          className="rounded-xl border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground"
          role="status"
          data-testid="flows-readonly-notice"
        >
          {t('readOnlyNotice')}
        </div>
      )}

      {org.isPending || flowsQuery.isPending ? (
        <ListSkeleton />
      ) : flowsQuery.error ? (
        <LoadError
          error={flowsQuery.error}
          refetch={flowsQuery.refetch}
          isFetching={flowsQuery.isFetching}
        />
      ) : (
        <Tabs value={tab} onValueChange={(next) => handleTabChange(next as 'flows' | 'templates')} className="gap-4">
          <div className="-mb-1 overflow-x-auto pb-1">
            <TabsList variant="line" className="w-max min-w-full justify-start border-b">
              <TabsTrigger
                value="flows"
                className="flex-none px-3 max-md:min-h-11"
                data-testid="flows-tab-my-flows"
              >
                {t('tabs.myFlows', { active: activeCount })}
              </TabsTrigger>
              <TabsTrigger
                value="templates"
                className="flex-none px-3 max-md:min-h-11"
                data-testid="flows-tab-templates"
              >
                {t('tabs.templates')}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="flows">
            <FlowList
              slug={slug}
              flows={flowsQuery.data ?? []}
              runs={isAdmin ? (runsQuery.data ?? []) : []}
              pendingByFlow={pendingByFlow.counts}
              isAdmin={isAdmin}
              togglingFlowId={togglingFlowId}
              onToggleStatus={(flow, enable) => void handleToggleStatus(flow, enable)}
              onEdit={openEditBuilder}
              onDryRun={(flow) => void handleOpenDryRun(flow)}
              onInspectRuns={(flow) => setRunsFlow(flow)}
              onArchive={(flow) => setArchiveTarget(flow)}
              onCreateNew={openCreateBuilder}
            />
          </TabsContent>

          <TabsContent value="templates">
            {templatesQuery.data ? (
              <FlowTemplatesGallery
                templates={templatesQuery.data}
                isAdmin={isAdmin}
                installingKey={installingAction?.mode === 'install' ? installingAction.key : null}
                customizingKey={
                  loadingCustomizeKey ?? (installingAction?.mode === 'customize' ? installingAction.key : null)
                }
                onInstall={(template) => void handleInstallTemplate(template, false)}
                onCustomize={(template) => void handleInstallTemplate(template, true)}
                onShowInstalled={() => handleTabChange('flows')}
              />
            ) : templatesQuery.error ? (
              <LoadError
                error={templatesQuery.error}
                refetch={templatesQuery.refetch}
                isFetching={templatesQuery.isFetching}
              />
            ) : (
              <ListSkeleton />
            )}
          </TabsContent>
        </Tabs>
      )}

      {isAdmin && (
        <>
          <FlowBuilderSheet
            open={builderOpen}
            initial={builderInitial}
            entities={legalEntities.entities}
            saving={createMutation.isPending || updateMutation.isPending}
            saveError={createMutation.error ?? updateMutation.error}
            onOpenChange={setBuilderOpen}
            onSaveCreate={handleSaveCreate}
            onSaveUpdate={handleSaveUpdate}
          />

          <FlowRunsDrawer
            slug={slug}
            flow={runsFlow}
            open={runsFlow !== null}
            pendingProposals={runsFlow ? (pendingByFlow.refs.get(runsFlow.id) ?? []) : []}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setRunsFlow(null);
            }}
          />

          <Sheet
            open={dryRunTarget !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setDryRunTarget(null);
            }}
          >
            <SheetContent closeLabel={common('close')} className="sm:max-w-xl" data-testid="flow-dry-run-sheet">
              <SheetHeader>
                <SheetTitle>
                  {dryRunTarget
                    ? t('dryRun.sheetTitle', { name: dryRunTarget.name })
                    : t('dryRun.sheetFallbackTitle')}
                </SheetTitle>
                <SheetDescription>{t('dryRun.sheetSubtitle')}</SheetDescription>
              </SheetHeader>
              <SheetBody>
                {dryRunLoading ? (
                  <ListSkeleton />
                ) : dryRunError != null ? (
                  <ErrorText>{errorMessage(dryRunError)}</ErrorText>
                ) : dryRunResult && dryRunTarget ? (
                  <FlowDryRunPanel result={dryRunResult} steps={dryRunTarget.steps} />
                ) : null}
              </SheetBody>
            </SheetContent>
          </Sheet>

          <ConfirmDialog
            open={archiveTarget !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setArchiveTarget(null);
            }}
            destructive
            title={t('archiveDialog.title')}
            description={t('archiveDialog.description', { name: archiveTarget?.name ?? '' })}
            confirm={t('archiveDialog.confirm')}
            onConfirm={() => {
              if (archiveTarget) {
                archiveMutation.mutate({ flowId: archiveTarget.id, idempotencyKey: crypto.randomUUID() });
              }
            }}
          />
        </>
      )}
    </PageCanvas>
  );
}
