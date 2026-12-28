// SPDX-License-Identifier: AGPL-3.0-only
// Ludy AI > Flows (Tự động hóa): cross-app automation workspace, starter presets, Visual Step Builder, Dry-Run preview, and Run History & Step Trace drawer (#13542, Refs #13365).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { FlowCreateInput, FlowDryRunResult, FlowUpdateInput, FlowView } from '@ludy/kernel-contract';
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
  buildInitialStateFromPreset,
  type BuilderInitialState,
} from '../components/flows/flow-builder-sheet.tsx';
import type { StarterFlowPreset } from '../components/flows/flow-catalog.ts';
import { FlowDryRunPanel } from '../components/flows/flow-dry-run-panel.tsx';
import { FlowList, type FlowPendingSummary } from '../components/flows/flow-list.tsx';
import { FlowRunsDrawer, type FlowPendingProposalRef } from '../components/flows/flow-runs-drawer.tsx';
import { FlowTemplatesGallery } from '../components/flows/flow-templates.tsx';
import { ErrorText, ListSkeleton, LoadError, PageCanvas, PageHeader } from '../components/ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { REVERSAL_KIND } from '../lib/reversal.ts';
import { bulkSelectable } from '../lib/review.ts';
import { toast } from '../lib/toast.ts';

export function AiFlowsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('aiFlowsPage');
  const common = useTranslations('common');
  useModulesVersion();
  const activeModules = installedModules();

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
  const [installingKey, setInstallingKey] = useState<string | null>(null);

  const invalidateFlows = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.flows.list.key() });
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

  async function handleQuickCreatePreset(preset: StarterFlowPreset, autoEnable: boolean) {
    setInstallingKey(preset.templateKey);
    try {
      const created = await client.flows.create({
        name: t(`presets.${preset.templateKey}.title` as never),
        description: t(`presets.${preset.templateKey}.summary` as never),
        templateKey: preset.templateKey,
        triggerType: preset.triggerType,
        triggerEvent: preset.triggerEvent,
        conditions: preset.conditions,
        steps: [...preset.steps],
        idempotencyKey: crypto.randomUUID(),
      });
      if (autoEnable) {
        try {
          await client.flows.enable({ flowId: created.id, idempotencyKey: crypto.randomUUID() });
          toast(t('toast.presetEnabled'));
        } catch (enableErr) {
          toast(`${t('toast.presetCreatedDraft')} ${errorMessage(enableErr)}`, 'error');
        }
      } else {
        toast(t('toast.presetCreatedDraft'));
      }
      setTab('flows');
      await invalidateFlows();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setInstallingKey(null);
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
    createMutation.reset();
    updateMutation.reset();
    setBuilderInitial(buildEmptyInitialState());
    setBuilderOpen(true);
  }

  function openEditBuilder(flow: FlowView) {
    createMutation.reset();
    updateMutation.reset();
    setBuilderInitial(buildInitialStateFromFlow(flow));
    setBuilderOpen(true);
  }

  function openPresetBuilder(preset: StarterFlowPreset) {
    createMutation.reset();
    updateMutation.reset();
    setBuilderInitial(
      buildInitialStateFromPreset(
        preset,
        t(`presets.${preset.templateKey}.title` as never),
        t(`presets.${preset.templateKey}.summary` as never),
      ),
    );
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
        <Tabs value={tab} onValueChange={(next) => setTab(next as 'flows' | 'templates')} className="gap-4">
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
            <FlowTemplatesGallery
              installedModules={activeModules}
              isAdmin={isAdmin}
              installingKey={installingKey}
              onQuickCreate={(preset, autoEnable) => void handleQuickCreatePreset(preset, autoEnable)}
              onCustomize={openPresetBuilder}
            />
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
