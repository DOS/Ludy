// The org chart and AI agents (ADR-0029, issue #258): positions held by members or agents, with every agent-held
// position labelled AI (section 9), the agent templates, the agents' status, max risk and daily run cap, the monthly
// budgets, and "Stop AI". In an org of several legal entities, owners choose each position's entities (#1763). The
// server enforces every rule; the screen hides what the viewer's role can never do.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { defaultCoworkerName, isKnownModule, type AiPriceCurrency } from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { AiMeter } from '../components/ai-meter.tsx';
import { CoworkerEntitlements, entitlementState } from '../components/coworker-entitlements.tsx';
import { FormDialog, useLive } from '../components/form-dialog.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { DataTable, Empty, ErrorText, Field, focusFirstInvalid, ListSkeleton, LoadError, PageCanvas, PageHeader, TableSkeleton, useFieldErrors } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { listCoworkers, type CoworkerEntitlementView } from '../lib/coworker-chat.ts';
import {
  EVERY_ENTITY,
  LE_SCOPE_MAX,
  activeCoworkers,
  agentPermissions,
  aiConnectionsVisible,
  budgetUsage,
  chartTree,
  defaultScope,
  deriveRoleKey,
  holderCandidates,
  isEveryEntity,
  parseBudgetLimitInput,
  resolvePositionTitle,
  resolveTemplateTitle,
  scopeNames,
  tidyBudgetLimitInput,
  toggleScopeEntity,
  type ActiveCoworkerKey,
  type AgentPermissions,
  type ChartNode,
  type KnownTemplateMsgKey,
  type LeScope,
} from '../lib/agents.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';

type Chart = Awaited<ReturnType<typeof orpc.chart.get.call>>;
type Position = Chart['positions'][number];
type Agent = Chart['agents'][number];
type KillSwitch = Chart['killSwitches'][number];
type Template = Awaited<ReturnType<typeof orpc.chart.templates.call>>[number];
type Member = { userId: string; email: string; displayName: string | null };
type Entity = { id: string; name: string; isDefault: boolean };

const RISKS = ['R0', 'R1', 'R2'] as const;
const AGENT_STATUSES = ['active', 'paused', 'retired'] as const;
// A Module by its canonical name in the reader's language; an unknown id keeps its id.
function useModuleName() {
  const t = useTranslations('modules');
  return (id: string) => (isKnownModule(id) ? t(id) : id);
}

// Template and position titles in the reader's language, without redundant " (AI)" suffixes.
function useTemplateLabels() {
  const t = useTranslations('agents');
  const translate = (key: KnownTemplateMsgKey) => t(`templateTitles.${key}`);
  return {
    templateTitle: (templateKey: string, fallbackTitle?: string) => resolveTemplateTitle(templateKey, fallbackTitle, translate),
    positionTitle: (title: string) => resolvePositionTitle(title, translate),
  };
}

const SCOPES = ['org', 'module', 'agent'] as const;

const refresh = () => void queryClient.invalidateQueries();

// The refusal of a request this screen sent. The chart, agent, template and budget commands and releasing a stop are
// R3 (ADR-0029), so they need a second factor verified in the last 5 minutes (P11): on STEP_UP_REQUIRED the step-up
// prompt asks for one, then `retry` sends the refused request again as it was (a refused request stores no
// idempotency key, so the same key is fine), and cancel drops it (#345). Any other refusal shows as text. While the
// prompt shows, the screen locks the fields of the refused request, so what is sent again is what is on screen, and
// the prompt sits outside any <form>: its own forms and buttons must not submit the screen's form.
function Refusal<V>({
  error,
  variables,
  retry,
  reset,
  action,
  className,
}: {
  error: unknown;
  variables: V | undefined;
  retry: (variables: V) => void;
  reset: () => void;
  action: string;
  className: string;
}) {
  if (!error) return null;
  if (isStepUpRequired(error)) {
    return (
      <div className="mt-2">
        <StepUpPrompt action={action} onVerified={() => variables !== undefined && retry(variables)} onCancel={reset} />
      </div>
    );
  }
  return <p className={className}>{errorMessage(error)}</p>;
}

// "Stop AI": owners and admins, R1, so it never waits for a second factor. One idempotency key per confirmation and per
// reason: a retry of the same request (a lost answer) replays with the same key, but the key is renewed whenever the
// reason is edited, so a changed reason is never sent under a key the server already holds for another reason
// (IDEMPOTENCY_MISMATCH). Renewing is safer than reading that error as "already stopped": the stop is not assumed, the
// new request is simply processed, and stopping twice only engages the switch again.
export function StopAi() {
  const t = useTranslations('agents');
  const tc = useTranslations('common');
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const stop = useMutation(orpc.agents.stop.mutationOptions({ onSuccess: refresh }));
  if (!open) {
    return (
      <div className="flex flex-col items-start gap-1 sm:items-end">
        <div className="flex items-center gap-1">
          <Button variant="destructive" onClick={() => setOpen(true)}>
            {t('stop')}
          </Button>
          <InfoPopover label={t('stopInfoLabel')} side="bottom" align="end">
            <p>{t('stopHint')}</p>
          </InfoPopover>
        </div>
        {stop.data && <p className="text-xs text-muted-foreground sm:text-right">{t('stopped', { count: String(stop.data.stoppedRuns) })}</p>}
      </div>
    );
  }
  return (
    <div className="max-w-sm space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm" role="alertdialog" aria-label={t('stopTitle')}>
      <p className="font-medium text-foreground">{t('stopTitle')}</p>
      <p className="text-muted-foreground">{t('stopBody')}</p>
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('stopReason')}</span>
        <Input
          value={reason}
          maxLength={500}
          onChange={(e) => {
            setReason(e.target.value);
            setKey(crypto.randomUUID());
          }}
          className="mt-1"
        />
      </label>
      <div className="flex gap-2">
        <Button
          loading={stop.isPending}
          variant="destructive"
          onClick={() =>
            stop.mutate(
              { scope: 'org', target: '*', ...(reason.trim() ? { reason: reason.trim() } : {}), idempotencyKey: key },
              {
                onSuccess: () => {
                  setOpen(false);
                  setReason('');
                  setKey(crypto.randomUUID());
                },
              },
            )
          }
        >
          {t('stopConfirm')}
        </Button>
        <Button variant="ghost" disabled={stop.isPending} onClick={() => setOpen(false)}>
          {tc('cancel')}
        </Button>
      </div>
      {stop.error && <ErrorText>{errorMessage(stop.error)}</ErrorText>}
    </div>
  );
}

function KillSwitches({ switches, agents, perms }: { switches: KillSwitch[]; agents: Agent[]; perms: AgentPermissions }) {
  const t = useTranslations('agents');
  const moduleName = useModuleName();
  const f = useFormat();
  const release = useMutation(orpc.agents.release.mutationOptions({ onSuccess: refresh }));
  if (switches.length === 0) return null;
  const scopeText = (k: KillSwitch) =>
    k.scope === 'org'
      ? t('scope.org')
      : k.scope === 'module'
        ? t('scopeModule', { module: moduleName(k.target) })
        : t('scopeAgent', { name: agents.find((a) => a.id === k.target)?.displayName ?? k.target });
  return (
    <Alert variant="destructive" className="mb-6 border-destructive/30 bg-destructive/10" role="status">
      <AlertTitle>{t('killSwitchOn')}</AlertTitle>
      <AlertDescription>
        <ul className="mt-2 space-y-2">
          {switches.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <strong>{scopeText(k)}</strong>. {t('killSwitchSince', { when: f.dateTime(k.engagedAt) })}
                {k.reason ? `. ${t('killSwitchReason', { reason: k.reason })}` : ''}
              </span>
              {perms.manage && (
                <Button size="sm" variant="outline" disabled={release.isPending} onClick={() => release.mutate({ id: k.id, idempotencyKey: crypto.randomUUID() })}>
                  {t('release')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs">{t('releaseHint')}</p>
        <Refusal
          error={release.error}
          variables={release.variables}
          retry={(v) => release.mutate(v)}
          reset={() => release.reset()}
          action={t('stepUpRelease')}
          className="mt-2 text-xs"
        />
      </AlertDescription>
    </Alert>
  );
}

// The legal entities of a position (#1763): every entity, or some of the org's, picked one by one. Shown only to owners
// of an org with more than one entity; the server checks the ids (POSITION_SCOPE_INVALID).
function LeScopePicker({ label, entities, value, onChange, disabled }: { label: string; entities: Entity[]; value: LeScope; onChange: (next: string[]) => void; disabled?: boolean }) {
  const t = useTranslations('agents');
  const every = isEveryEntity(value);
  return (
    <fieldset className="text-xs" disabled={disabled}>
      <legend className="text-subtle-foreground">{label}</legend>
      <NativeSelect
        className="mt-1 w-full"
        aria-label={t('leScopeMode')}
        value={every ? 'every' : 'some'}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value === 'every' ? [...EVERY_ENTITY] : defaultScope(entities))}
      >
        <NativeSelectOption value="every">{t('leScopeEvery')}</NativeSelectOption>
        <NativeSelectOption value="some">{t('leScopeSome')}</NativeSelectOption>
      </NativeSelect>
      {!every && (
        <ul className="mt-2 space-y-1">
          {entities.map((e) => (
            <li key={e.id}>
              <label className="flex min-h-6 items-center gap-2 text-foreground">
                <Checkbox
                  checked={value.includes(e.id)}
                  // The commands take at most LE_SCOPE_MAX entities one by one; more is every entity.
                  disabled={disabled || (!value.includes(e.id) && value.length >= LE_SCOPE_MAX)}
                  onCheckedChange={(checked) => onChange(toggleScopeEntity(value, e.id, checked, entities))}
                />
                <span className="break-words">{e.name}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {!every && value.length === 0 && (
        <p className="mt-1 text-destructive" role="alert">
          {t('leScopeNone')}
        </p>
      )}
    </fieldset>
  );
}

const scopeReady = (scope: LeScope) => isEveryEntity(scope) || scope.length > 0;

// A position's legal entities as text, and for owners the control that changes them (kernel.position.update, R3).
function PositionScope({ position, entities, manage }: { position: Position; entities: Entity[]; manage: boolean }) {
  const t = useTranslations('agents');
  const tc = useTranslations('common');
  const { positionTitle } = useTemplateLabels();
  const displayTitle = positionTitle(position.title);
  const [editing, setEditing] = useState<string[] | null>(null);
  const update = useMutation(
    orpc.chart.updatePosition.mutationOptions({
      onSuccess: () => {
        setEditing(null);
        refresh();
      },
    }),
  );
  const locked = isStepUpRequired(update.error);
  const names = scopeNames(position.leScope, entities);
  return (
    <div className="mt-1">
      <p className="text-xs text-subtle-foreground">
        {t('leScopeShown', { names: names === null ? t('leScopeEvery') : names.length > 0 ? names.join(', ') : t('leScopeUnnamed') })}
      </p>
      {manage && editing === null && (
        <Button
          size="sm"
          variant="outline"
          className="mt-1"
          aria-label={t('leScopeEditOf', { title: displayTitle })}
          onClick={() => {
            update.reset();
            setEditing([...position.leScope]);
          }}
        >
          {t('leScopeEdit')}
        </Button>
      )}
      {manage && editing !== null && (
        <div className="mt-2 space-y-2 rounded-lg border bg-muted/40 p-2">
          <LeScopePicker label={t('leScope')} entities={entities} value={editing} onChange={setEditing} disabled={update.isPending || locked} />
          <div className="flex flex-wrap gap-2">
            <Button
              loading={update.isPending}
              size="sm"
              disabled={update.isPending || locked || !scopeReady(editing)}
              onClick={() => update.mutate({ id: position.id, leScope: editing, idempotencyKey: crypto.randomUUID() })}
            >
              {t('save')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={update.isPending}
              onClick={() => {
                // A refused request waiting for a second factor is dropped too, so it is never sent after a cancel.
                update.reset();
                setEditing(null);
              }}
            >
              {tc('cancel')}
            </Button>
          </div>
        </div>
      )}
      <Refusal
        error={update.error}
        variables={update.variables}
        retry={(v) => update.mutate(v)}
        reset={() => update.reset()}
        action={t('stepUpLeScope', { title: displayTitle })}
        className="mt-1 text-xs text-destructive"
      />
    </div>
  );
}

function holderValue(holder: Position['holder']): string {
  if (!holder) return '';
  return holder.type === 'agent' ? `agent:${holder.agentId}` : `user:${holder.userId}`;
}

// Owner control: gives the position to a member or an agent, or vacates it. Picking only proposes the change: the R3
// assign is sent after an inline confirmation, since it changes who acts in the organization's name.
function AssignHolder({ position, members, agents }: { position: Position; members: Member[]; agents: Agent[] }) {
  const t = useTranslations('agents');
  const tc = useTranslations('common');
  const { positionTitle } = useTemplateLabels();
  const displayTitle = positionTitle(position.title);
  const [pending, setPending] = useState<string | null>(null);
  const assign = useMutation(
    orpc.chart.assign.mutationOptions({
      onSuccess: () => {
        setPending(null);
        refresh();
      },
    }),
  );
  const current = holderValue(position.holder);
  const locked = isStepUpRequired(assign.error);
  const labelOf = (value: string): string => {
    const [type, id] = value.split(':');
    if (type === 'user') {
      const m = members.find((x) => x.userId === id);
      return t('holderMember', { name: m ? (m.displayName ?? m.email) : (id ?? '') });
    }
    return t('holderAgent', { name: agents.find((a) => a.id === id)?.displayName ?? id ?? '' });
  };
  const send = (value: string) => {
    const [type, id] = value.split(':');
    const holder = type === 'user' && id ? { type: 'user' as const, userId: id } : type === 'agent' && id ? { type: 'agent' as const, agentId: id } : null;
    assign.mutate({ id: position.id, holder, idempotencyKey: crypto.randomUUID() });
  };
  return (
    <div className="mt-2">
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('holder')}</span>
        <NativeSelect
          size="sm"
          className="mt-1 w-full"
          value={pending ?? current}
          disabled={assign.isPending || locked}
          onChange={(e) => {
            assign.reset();
            setPending(e.target.value === current ? null : e.target.value);
          }}
        >
          <NativeSelectOption value="">{t('holderVacant')}</NativeSelectOption>
          {members.map((m) => (
            <NativeSelectOption key={m.userId} value={`user:${m.userId}`}>
              {t('holderMember', { name: m.displayName ?? m.email })}
            </NativeSelectOption>
          ))}
          {agents.map((a) => (
            <NativeSelectOption key={a.id} value={`agent:${a.id}`}>
              {t('holderAgent', { name: a.displayName })}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      {pending !== null && !locked && (
        <div className="mt-2 space-y-2 rounded-lg border border-warning/30 bg-warning/10 p-2 text-xs" role="alertdialog" aria-label={t('assignConfirmTitle')}>
          <p className="text-foreground">{pending === '' ? t('assignConfirmVacate', { title: displayTitle }) : t('assignConfirm', { title: displayTitle, holder: labelOf(pending) })}</p>
          <div className="flex gap-2">
            <Button loading={assign.isPending} size="sm" onClick={() => send(pending)}>
              {t('assignConfirmButton')}
            </Button>
            <Button size="sm" variant="ghost" disabled={assign.isPending} onClick={() => setPending(null)}>
              {tc('cancel')}
            </Button>
          </div>
        </div>
      )}
      <Refusal
        error={assign.error}
        variables={assign.variables}
        retry={(v) => assign.mutate(v)}
        reset={() => assign.reset()}
        action={t('stepUpAssign', { title: displayTitle })}
        className="mt-1 text-xs text-destructive"
      />
    </div>
  );
}

// entities: the org's legal entities when it has more than one, else none (the screen then shows no scope).
type PositionContext = {
  members: Member[];
  agents: Agent[];
  positions: Position[];
  templateRoles: ReadonlyMap<string, string>;
  perms: AgentPermissions;
  entities: Entity[];
};

export function PositionNode({ node, ctx }: { node: ChartNode<Position>; ctx: PositionContext }) {
  const t = useTranslations('agents');
  const moduleName = useModuleName();
  const { positionTitle } = useTemplateLabels();
  const p = node.position;
  const holder = p.holder;
  return (
    <li>
      <Card className="gap-1 p-3" data-testid="position">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{positionTitle(p.title)}</span>
          {holder?.ai && (
            // ADR-0029 section 9: an agent-held position is always labelled as AI.
            <Badge variant="secondary" aria-label={t('aiBadge')}>
              {t('aiBadge')}
            </Badge>
          )}
          {p.status === 'paused' && <Badge variant="warning">{t('positionPaused')}</Badge>}
          {p.status === 'archived' && <Badge variant="outline">{t('positionArchived')}</Badge>}
        </div>
        <p className="text-xs text-subtle-foreground">{t('positionModuleShown', { module: moduleName(p.module) })}</p>
        {ctx.entities.length > 1 && <PositionScope position={p} entities={ctx.entities} manage={ctx.perms.manage} />}
        <p className="text-sm text-muted-foreground">
          {holder === null
            ? t('vacant')
            : holder.type === 'agent'
              ? t('holderAgent', { name: holder.name ?? '' })
              : t('holderMember', { name: holder.displayName ?? holder.email ?? holder.userId })}
        </p>
        {ctx.perms.manage && <AssignHolder position={p} members={ctx.members} agents={holderCandidates(p, ctx.agents, ctx.positions, ctx.templateRoles)} />}
      </Card>
      {node.children.length > 0 && (
        <ul className="mt-2 space-y-2 border-l border-border pl-4">
          {node.children.map((child) => (
            <PositionNode key={child.position.id} node={child} ctx={ctx} />
          ))}
        </ul>
      )}
    </li>
  );
}

// entitiesReady: the org's legal entities are known (an owner's create waits for them, so it never sends no scope
// in an org of several only because the list has not loaded or failed).
type AddPositionProps = {
  positions: Position[];
  templates?: readonly Template[];
  entities: Entity[];
  entitiesReady: boolean;
};

// "Thêm vị trí" opens the dialog below (#3608); nothing is left open under the chart.
function AddPosition(props: AddPositionProps) {
  const t = useTranslations('agents');
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4">
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        {t('addPosition')}
      </Button>
      {open && <AddPositionDialog {...props} onClose={() => setOpen(false)} />}
    </div>
  );
}

// `defaultMore`: the options under "Tùy chọn khác" start open (a test of the form reads them; people open them with the button).
export function AddPositionDialog({ positions, templates = [], entities, entitiesReady, onClose, defaultMore = false }: AddPositionProps & { onClose: () => void; defaultMore?: boolean }) {
  const t = useTranslations('agents');
  const moduleName = useModuleName();
  const { templateTitle, positionTitle } = useTemplateLabels();
  useModulesVersion(); // the apps of the org can change while this screen is open
  const modules = installedModules();
  const [more, setMore] = useState(defaultMore);
  const moreId = useId();
  const [title, setTitle] = useState('');
  const [module, setModule] = useState(modules[0] ?? 'kernel');
  // An app the org just switched off is no longer a choice: the form falls back to the first one that is on.
  const chosenModule = modules.includes(module) ? module : (modules[0] ?? 'kernel');
  const moduleTemplates: Template[] = [];
  const seenRoles = new Set<string>();
  for (const tpl of templates) {
    if (tpl.module === chosenModule && !seenRoles.has(tpl.roleKey)) {
      seenRoles.add(tpl.roleKey);
      moduleTemplates.push(tpl);
    }
  }
  const [presetRole, setPresetRole] = useState('');
  const selectedPreset = moduleTemplates.some((tpl) => tpl.roleKey === presetRole) ? presetRole : '';
  const selectedPresetIndex = selectedPreset ? String(moduleTemplates.findIndex((tpl) => tpl.roleKey === selectedPreset)) : '';
  const [reportsTo, setReportsTo] = useState('');
  // Until the owner picks, the org's default entity, which the server gives a new position anyway.
  const [picked, setPicked] = useState<string[] | null>(null);
  const leScope = picked ?? defaultScope(entities);
  const live = useLive();
  const [key] = useState(() => crypto.randomUUID());
  const create = useMutation(orpc.chart.createPosition.mutationOptions({ onSuccess: refresh }));
  const cleared = { onSuccess: onClose };
  const blocked = !entitiesReady || (entities.length > 1 && !scopeReady(leScope));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (blocked || !title.trim()) return;
    const trimmed = title.trim();
    const roleKey =
      selectedPreset ||
      deriveRoleKey(
        trimmed,
        chosenModule,
        positions.map((p) => p.roleKey),
      );
    create.mutate(
      { title: trimmed, module: chosenModule, roleKey, reportsTo: reportsTo || null, ...(entities.length > 1 ? { leScope } : {}), idempotencyKey: key },
      cleared,
    );
  };
  const locked = isStepUpRequired(create.error);
  return (
    <FormDialog
      title={t('addPosition')}
      busy={create.isPending}
      dirty={title.trim() !== '' || reportsTo !== '' || presetRole !== '' || picked !== null}
      submitLabel={t('addPosition')}
      submitDisabled={locked || blocked || !title.trim()}
      onClose={onClose}
      onSubmit={submit}
      outside={
        locked ? (
          <Refusal
            error={create.error}
            variables={create.variables}
            retry={(v) => live.current && create.mutate(v, cleared)}
            reset={() => create.reset()}
            action={t('stepUpAddPosition', { title: create.variables?.title ?? '' })}
            className="text-xs text-destructive"
          />
        ) : null
      }
    >
      {/* The name first: it is what the owner knows. The role code is made from it and the app, never typed. */}
      <Field label={t('positionTitle')}>
        {(control) => <Input {...control} required maxLength={200} value={title} disabled={locked} onChange={(e) => setTitle(e.target.value)} />}
      </Field>
      <Field label={t('positionModule')}>
        {(control) => (
          <NativeSelect
            {...control}
            value={chosenModule}
            disabled={locked}
            onChange={(e) => {
              setModule(e.target.value);
              setPresetRole('');
            }}
          >
            {modules.map((m) => (
              <NativeSelectOption key={m} value={m}>
                {moduleName(m)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Button type="button" variant="ghost" size="sm" className="justify-self-start" aria-expanded={more} aria-controls={moreId} onClick={() => setMore((m) => !m)}>
        {t('moreOptions')}
      </Button>
      {more && (
        <div id={moreId} className="grid gap-3">
          <Field label={t('reportsTo')}>
            {(control) => (
              <NativeSelect {...control} value={reportsTo} disabled={locked} onChange={(e) => setReportsTo(e.target.value)}>
                <NativeSelectOption value="">{t('reportsToOwners')}</NativeSelectOption>
                {positions.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {positionTitle(p.title)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
          {moduleTemplates.length > 0 && (
            <Field label={t('positionRolePreset')}>
              {(control) => (
                <NativeSelect
                  {...control}
                  value={selectedPresetIndex}
                  disabled={locked}
                  onChange={(e) => setPresetRole(e.target.value === '' ? '' : (moduleTemplates[Number(e.target.value)]?.roleKey ?? ''))}
                >
                  <NativeSelectOption value="">{t('positionRoleAuto')}</NativeSelectOption>
                  {moduleTemplates.map((tpl, idx) => (
                    <NativeSelectOption key={tpl.key} value={String(idx)}>
                      {templateTitle(tpl.key, tpl.title)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
          )}
          {entities.length > 1 && <LeScopePicker label={t('leScope')} entities={entities} value={leScope} onChange={setPicked} disabled={locked} />}
        </div>
      )}
      {create.error && !locked && <ErrorText>{errorMessage(create.error)}</ErrorText>}
    </FormDialog>
  );
}

// Owner controls for one agent: status, max risk and daily run cap, saved together.
export function AgentRow({ agent, templateTitle, perms }: { agent: Agent; templateTitle?: string | undefined; perms: AgentPermissions }) {
  const t = useTranslations('agents');
  const tc = useTranslations('common');
  const { templateTitle: resolveTpl } = useTemplateLabels();
  const [status, setStatus] = useState(agent.status);
  const [maxRisk, setMaxRisk] = useState(agent.maxRisk);
  const [cap, setCap] = useState(String(agent.dailyRunCap));
  const [confirmRetire, setConfirmRetire] = useState(false);
  const update = useMutation(orpc.agents.update.mutationOptions({ onSuccess: refresh }));
  const capValue = Number(cap);
  const capValid = Number.isInteger(capValue) && capValue >= 1 && capValue <= 10000;
  const changed = status !== agent.status || maxRisk !== agent.maxRisk || capValue !== agent.dailyRunCap;
  const editable = perms.manage && agent.status !== 'retired';
  const locked = isStepUpRequired(update.error);
  const retiring = status === 'retired' && agent.status !== 'retired';
  const send = () => {
    setConfirmRetire(false);
    update.mutate({
      id: agent.id,
      ...(status !== agent.status ? { status } : {}),
      ...(maxRisk !== agent.maxRisk ? { maxRisk } : {}),
      ...(capValue !== agent.dailyRunCap ? { dailyRunCap: capValue } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };
  return (
    <TableRow data-testid="agent-row">
      <TableCell>
        <span className="font-medium text-foreground">{agent.displayName}</span>{' '}
        <Badge variant="secondary">{t('aiBadge')}</Badge>
      </TableCell>
      <TableCell className="text-xs text-muted-foreground">{resolveTpl(agent.templateKey, templateTitle)}</TableCell>
      <TableCell>
        {editable ? (
          <NativeSelect size="sm" aria-label={t('colStatus')} value={status} disabled={locked} onChange={(e) => {
              setStatus(e.target.value as typeof status);
              setConfirmRetire(false);
            }}>
            {AGENT_STATUSES.map((s) => (
              <NativeSelectOption key={s} value={s}>
                {t(`status.${s}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : (
          <Badge variant={agent.status === 'active' ? 'success' : 'outline'}>{t(`status.${agent.status}`)}</Badge>
        )}
        {editable && status === 'retired' && agent.status !== 'retired' && <p className="mt-1 text-xs text-warning">{t('retireHint')}</p>}
      </TableCell>
      <TableCell>
        {editable ? (
          <NativeSelect size="sm" aria-label={t('colMaxRisk')} value={maxRisk} disabled={locked} onChange={(e) => setMaxRisk(e.target.value as typeof maxRisk)}>
            {RISKS.map((r) => (
              <NativeSelectOption key={r} value={r}>
                {r}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : (
          agent.maxRisk
        )}
      </TableCell>
      <TableCell>
        {editable ? (
          <Input aria-label={t('colDailyCap')} type="number" min={1} max={10000} value={cap} disabled={locked} onChange={(e) => setCap(e.target.value)} className="w-24" />
        ) : (
          agent.dailyRunCap
        )}
      </TableCell>
      <TableCell>
        {editable && !confirmRetire && (
          <Button size="sm" loading={update.isPending} disabled={!changed || !capValid || locked} onClick={() => (retiring ? setConfirmRetire(true) : send())}>
            {t('save')}
          </Button>
        )}
        {editable && confirmRetire && (
          // Retiring cannot be undone, so it is sent only after this confirmation.
          <div className="max-w-56 space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs" role="alertdialog" aria-label={t('retireConfirmTitle')}>
            <p className="text-foreground">{t('retireConfirm', { name: agent.displayName })}</p>
            <div className="flex gap-2">
              <Button size="sm" variant="destructive" onClick={send}>
                {t('retireConfirmButton')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmRetire(false)}>
                {tc('cancel')}
              </Button>
            </div>
          </div>
        )}
        <Refusal
          error={update.error}
          variables={update.variables}
          retry={(v) => update.mutate(v)}
          reset={() => update.reset()}
          action={t('stepUpUpdateAgent', { name: agent.displayName })}
          className="mt-1 text-xs text-destructive"
        />
      </TableCell>
    </TableRow>
  );
}

function Templates({ perms, entities, entitiesReady }: { perms: AgentPermissions; entities: Entity[]; entitiesReady: boolean }) {
  const t = useTranslations('agents');
  const moduleName = useModuleName();
  const { templateTitle } = useTemplateLabels();
  const templates = useQuery(orpc.chart.templates.queryOptions());
  const install = useMutation(orpc.chart.installTemplate.mutationOptions({ onSuccess: refresh }));
  // The entities of the next agent installed; until the owner picks, the org's default entity, as the server would.
  const [picked, setPicked] = useState<string[] | null>(null);
  const leScope = picked ?? defaultScope(entities);
  // Shown only while some template can be installed.
  const scoped = perms.manage && entities.length > 1 && (templates.data ?? []).some((tpl) => tpl.moduleEnabled);
  return (
    <section className="mt-8">
      <h2 className="mb-3 text-sm font-semibold text-foreground">{t('templatesTitle')}</h2>
      {scoped && (
        <div className="mb-3 max-w-md rounded-lg border bg-muted/40 p-3">
          <LeScopePicker label={t('leScopeInstall')} entities={entities} value={leScope} onChange={setPicked} disabled={install.isPending || isStepUpRequired(install.error)} />
        </div>
      )}
      {templates.isPending ? (
        <ListSkeleton rows={2} />
      ) : templates.error ? (
        <LoadError error={templates.error} refetch={templates.refetch} isFetching={templates.isFetching} />
      ) : templates.data.length === 0 ? (
        <Empty title={t('noTemplates')} />
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {templates.data.map((tpl) => (
            <li key={tpl.key}>
              <Card className="gap-2 p-3" data-testid="template">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{templateTitle(tpl.key, tpl.title)}</span>
                  <Badge variant="secondary">{t('aiBadge')}</Badge>
                </div>
                <p className="text-xs text-subtle-foreground">{t('templateMeta', { module: moduleName(tpl.module), risk: tpl.maxRisk, cap: String(tpl.dailyRunCap) })}</p>
                {defaultCoworkerName(tpl.module) && <p className="text-xs text-subtle-foreground">{t('defaultName', { name: defaultCoworkerName(tpl.module) ?? '' })}</p>}
                {!tpl.moduleEnabled && (
                  <Alert className="border-warning/30 bg-warning/10 text-warning" role="note">
                    <AlertDescription className="text-warning">{t('moduleDisabled', { module: moduleName(tpl.module) })}</AlertDescription>
                  </Alert>
                )}
                {perms.manage && (
                  <div>
                    <Button
                      size="sm"
                      disabled={!tpl.moduleEnabled || install.isPending || !entitiesReady || (scoped && !scopeReady(leScope))}
                      onClick={() => install.mutate({ templateKey: tpl.key, ...(scoped ? { leScope } : {}), idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('install')}
                    </Button>
                  </div>
                )}
              </Card>
            </li>
          ))}
        </ul>
      )}
      {install.data && <p className="mt-2 text-sm text-success">{t('installed')}</p>}
      {install.error && !isStepUpRequired(install.error) && (
        <div className="mt-2">
          <ErrorText>{errorMessage(install.error)}</ErrorText>
        </div>
      )}
      {isStepUpRequired(install.error) && (
        <Refusal
          error={install.error}
          variables={install.variables}
          retry={(v) => install.mutate(v)}
          reset={() => install.reset()}
          action={t('stepUpInstall', {
            title: install.variables?.templateKey
              ? templateTitle(
                  install.variables.templateKey,
                  templates.data?.find((tpl) => tpl.key === install.variables?.templateKey)?.title,
                )
              : '',
          })}
          className="text-sm text-destructive"
        />
      )}
    </section>
  );
}

type BudgetField = 'target' | 'limit' | 'warnPercent';

// "Đặt ngân sách" opens the dialog below (#3608).
function BudgetForm({ agents, currency, ready }: { agents: Agent[]; currency: AiPriceCurrency | null; ready: boolean }) {
  const t = useTranslations('agents');
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4">
      <Button type="button" variant="outline" disabled={!ready} onClick={() => setOpen(true)}>
        {t('setBudget')}
      </Button>
      {open && <BudgetDialog agents={agents} currency={currency} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function BudgetDialog({
  agents,
  currency = null,
  onClose,
}: {
  agents: Agent[];
  currency?: AiPriceCurrency | null | undefined;
  onClose: () => void;
}) {
  const t = useTranslations('agents');
  const moduleName = useModuleName();
  useModulesVersion(); // the apps of the org can change while this screen is open
  const modules = installedModules();
  const [scope, setScope] = useState<(typeof SCOPES)[number]>('org');
  const [target, setTarget] = useState('*');
  // A module target the org just switched off is no longer chosen: the select shows an empty choice until the owner picks one that is on.
  const chosenTarget = scope === 'module' && !modules.includes(target) ? '' : target;
  const [limit, setLimit] = useState('');
  const [warnPercent, setWarnPercent] = useState('80');
  const [hardStop, setHardStop] = useState(true);
  const set = useMutation(orpc.agents.setBudget.mutationOptions({ onSuccess: refresh }));
  const live = useLive();
  const done = { onSuccess: onClose };
  const resolvedCurrency: AiPriceCurrency | null = currency ?? null;
  const unitLabel = resolvedCurrency ?? t('budgetUnitDefault');
  const limitHint =
    resolvedCurrency === 'VND'
      ? t('budgetLimitHintVnd')
      : resolvedCurrency === 'USD'
        ? t('budgetLimitHintUsd')
        : t('budgetLimitHintDefault');
  const limitInvalidMessage = resolvedCurrency === 'VND' ? t('budgetAmountInvalidVnd') : t('budgetAmountInvalid');
  const targets: Array<{ value: string; label: string }> =
    scope === 'org' ? [{ value: '*', label: t('scope.org') }] : scope === 'module' ? modules.map((m) => ({ value: m, label: moduleName(m) })) : agents.map((a) => ({ value: a.id, label: a.displayName }));
  const parsedLimit = parseBudgetLimitInput(limit, resolvedCurrency);
  const warn = Number(warnPercent);
  const warnOk = Number.isInteger(warn) && warn >= 1 && warn <= 100;
  // Each error sits under its field, checked on leaving it and on submit (DESIGN.md §4.2, #2004); the server checks again.
  const ids = useId();
  const idOf = (field: BudgetField) => `${ids}-${field}`;
  const fields = useFieldErrors<BudgetField>((field) =>
    field === 'limit' ? (parsedLimit !== null ? null : limitInvalidMessage) : field === 'warnPercent' ? (warnOk ? null : t('warnPercentInvalid')) : chosenTarget ? null : t('budgetTargetMissing'),
  );
  const pickScope = (next: (typeof SCOPES)[number]) => {
    setScope(next);
    setTarget(next === 'org' ? '*' : next === 'module' ? (modules[0] ?? '') : (agents[0]?.id ?? ''));
    fields.edit('target');
  };
  const locked = isStepUpRequired(set.error);
  return (
    <FormDialog
      title={t('setBudget')}
      busy={set.isPending}
      dirty={limit.trim() !== '' || scope !== 'org' || warnPercent !== '80' || !hardStop}
      submitLabel={t('setBudget')}
      submitDisabled={locked}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        if (!fields.checkAll(['target', 'limit', 'warnPercent']) || parsedLimit === null) {
          focusFirstInvalid(event.currentTarget);
          return;
        }
        set.mutate({ scope, target: chosenTarget, monthlyLimit: parsedLimit, warnPercent: warn, hardStop, idempotencyKey: crypto.randomUUID() }, done);
      }}
      outside={locked ? <Refusal error={set.error} variables={set.variables} retry={(v) => live.current && set.mutate(v, done)} reset={() => set.reset()} action={t('stepUpBudget')} className="text-xs text-destructive" /> : null}
    >
      {/* The amount first: it is what the owner decides. The scope starts at the whole org. */}
      <Field id={idOf('limit')} label={t('budgetLimitWithUnit', { unit: unitLabel })} hint={limitHint} error={fields.of('limit')}>
        {(c) => (
          <div className="flex items-center gap-2">
            <Input
              {...c}
              inputMode="decimal"
              required
              className="min-w-0 flex-1"
              value={limit}
              disabled={locked}
              onChange={(e) => {
                setLimit(e.target.value);
                fields.edit('limit');
              }}
              onBlur={(e) => {
                const tidied = tidyBudgetLimitInput(e.target.value, resolvedCurrency);
                if (tidied !== e.target.value) setLimit(tidied);
                fields.blur('limit', tidied);
              }}
            />
            <span aria-hidden="true" data-testid="budget-limit-unit" className="shrink-0 text-sm font-medium text-muted-foreground">
              {unitLabel}
            </span>
          </div>
        )}
      </Field>
      <Field label={t('budgetScope')}>
        {(c) => (
          <NativeSelect {...c} value={scope} disabled={locked} onChange={(e) => pickScope(e.target.value as (typeof SCOPES)[number])}>
            {SCOPES.map((sc) => (
              <NativeSelectOption key={sc} value={sc}>
                {t(`scope.${sc}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      {scope !== 'org' && (
        <Field id={idOf('target')} label={t('budgetTarget')} error={fields.of('target')}>
          {(c) => (
            <NativeSelect
              {...c}
              value={chosenTarget}
              disabled={locked}
              onChange={(e) => {
                setTarget(e.target.value);
                fields.edit('target');
              }}
            >
              {chosenTarget === '' && (
                <NativeSelectOption value="" disabled>
                  {''}
                </NativeSelectOption>
              )}
              {targets.map((o) => (
                <NativeSelectOption key={o.value} value={o.value}>
                  {o.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
      )}
      <Field id={idOf('warnPercent')} label={t('warnPercent')} error={fields.of('warnPercent')}>
        {(c) => (
          <Input
            {...c}
            type="number"
            min={1}
            max={100}
            value={warnPercent}
            disabled={locked}
            onChange={(e) => {
              setWarnPercent(e.target.value);
              fields.edit('warnPercent');
            }}
            onBlur={(e) => fields.blur('warnPercent', e.target.value)}
          />
        )}
      </Field>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={hardStop} disabled={locked} onCheckedChange={(checked) => setHardStop(checked)} />
        {t('hardStop')}
      </label>
      {set.error && !locked && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </FormDialog>
  );
}

// The features the app has a name for (aiMeter.features); the keys are the server's with the dot as an underscore.
// `finance_ly_ops_turn` is retained solely as a retired/legacy meter label for historical usage rows (#1210, #8549).
const AI_FEATURE_NAMES = ['finance_invoice_extract', 'finance_ask_books', 'finance_ly_ops_turn', 'finance_ly_action_draft', 'finance_export_template_suggest', 'social_draft', 'social_rewrite', 'social_hashtags', 'social_alt_text', 'social_ideas', 'social_summary', 'social_landing_page_draft', 'social_landing_catalog_copy_draft', 'social_landing_flash_copy_draft', 'social_campaign_qr_copy_draft', 'social_marketing_campaign_kit_draft', 'social_marketing_campaign_roi_brief', 'social_testimonial_quote', 'social_landing_testimonials', 'social_promo_copy_draft', 'social_workshop_promo_draft', 'social_listening_triage', 'social_label_suggest', 'social_inbox_bottleneck_digest', 'email_draft', 'email_rewrite', 'email_campaign_summary', 'email_sequence_funnel_summary', 'email_journey_recommend', 'email_journey_step_copy', 'email_reply_opt_out', 'email_send_time_explain', 'messenger_vy_mention', 'mail_triage_and_extract', 'mail_thread_summary', 'mail_reply_draft', 'crm_booking_schedule', 'conversation_draft', 'conversation_faq_mining', 'conversation_comment_rule_suggest', 'conversation_attachment_transcribe', 'conversation_attachment_summary', 'conversation_intent', 'conversation_contact_rank', 'conversations_task_title_suggest', 'crm_company_rank', 'crm_quote_suggest', 'crm_chat_order_suggest', 'crm_help_article_draft', 'crm_lead_triage', 'crm_help_center_reply_draft', 'crm_deal_followup_draft', 'crm_order_payment_reminder', 'crm_booking_deposit_reminder', 'crm_loyalty_message_suggest', 'crm_loyalty_campaign_suggest', 'crm_referral_message_suggest', 'crm_referral_campaign_suggest', 'crm_customer_portal_suggest', 'crm_csat_recovery', 'crm_order_return_triage', 'crm_followup_draft', 'crm_retainer_renewal_draft', 'crm_service_pack_renewal', 'crm_group_session_waitlist_offer', 'crm_gift_card_expiry_reminder', 'crm_gift_card_promo_copy', 'crm_affiliate_promo_kit', 'crm_affiliate_settlement_notice', 'crm_lifecycle_message_suggest', 'crm_lifecycle_birthday_campaign_suggest', 'crm_restock_waitlist_notice_draft', 'crm_lead_score_followup', 'crm_rep_mailbox_extract', 'crm_meeting_brief', 'crm_meeting_research', 'crm_contact_profile_extract', 'crm_enrichment_prioritize', 'crm_enrichment_signature', 'crm_pipeline_insights', 'crm_attribution_brief', 'crm_company_dossier', 'crm_dy_bundle', 'crm_custom_fields_fill_suggest', 'crm_shipping_recommendation', 'finance_payment_reminder', 'finance_reminder_draft', 'finance_stock_match', 'finance_stock_reorder', 'finance_stock_columns', 'finance_cash_forecast_columns', 'finance_einvoice_draft', 'finance_einvoice_rate_explain', 'finance_einvoice_reason_suggest', 'finance_payroll_prepare', 'finance_payroll_flag', 'finance_payroll_explain', 'finance_labor_check', 'hr_recruiting_brief', 'hr_attendance_anomaly', 'hr_cv_extract', 'hr_probation_summary', 'hr_request_draft', 'hr_policy_qa', 'hr_addendum_check', 'hr_okr_checkin_draft', 'hr_shift_coverage_suggest', 'hr_executive_digest', 'hr_raise_impact_summary', 'hr_absence_coverage_summary', 'hr_receipt_ocr', 'hr_job_description_draft', 'hr_scorecard_summary', 'hr_one_on_one_summary', 'hr_pulse_summary', 'hr_payslip_delivery_summary', 'hr_salary_advance_summary', 'hr_asset_clearance_summary', 'hr_certificate_compliance_summary', 'hr_document_checklist_summary', 'hr_recognition_discipline_summary', 'hr_approval_triage', 'hr_candidate_email_draft', 'hr_candidate_screen_draft', 'hr_review_draft', 'hr_pit_finalization_summary', 'hr_contractor_payout_check', 'hr_preboarding_readiness', 'hr_journey_audit', 'hr_shift_schedule_check', 'hr_timesheet_freeze_check', 'hr_payroll_variance_digest', 'hr_payroll_gl_reconcile_explain', 'hr_payroll_pit_annual_explain', 'hr_payroll_bhxh_reconcile_explain', 'hr_offboarding_blocker_explain', 'hr_contract_conversion_audit', 'hr_self_payslip_variance_explain', 'hr_payroll_close_audit', 'hr_team_manager_coverage_advise', 'hr_attendance_pay_brief', 'hr_staff_expense_brief', 'hr_commission_brief', 'hr_budget_brief', 'hr_global_payroll_brief', 'hr_guided_payroll_brief', 'hr_job_pay_change_brief', 'hr_performance_comp_brief', 'hr_leave_calendar_brief', 'hr_attendance_workbench_brief', 'hr_recruiting_pipeline_brief', 'hr_vy_ops_dispatch', 'today_brief', 'today_weekly', 'kernel_coworker_chat', 'kernel_external_mcp_tool', 'ads_campaign_draft', 'ads_autopilot_draft', 'ads_optimization_proposals', 'ads_creative_copy', 'ads_creative_image', 'ads_conversion_signal_health', 'ads_autopilot_note', 'finance_overview_explain', 'finance_month_close_explain', 'finance_month_end_summary', 'finance_close_autopilot_brief', 'finance_portal_three_way_brief', 'finance_cfo_flash_report', 'finance_variance_memo_draft', 'finance_tax_calendar_brief', 'finance_year_end_explain', 'finance_household_qtt_explain', 'finance_expense_variance_note', 'finance_unusual_entries_note', 'finance_quarter_summary_note', 'finance_cit_estimate_note', 'finance_fct_classify', 'finance_capitalization_guard_classify', 'finance_tax_risk_explanation_draft', 'finance_owner_tax_brief', 'finance_supplier_risk_summary', 'finance_cit_evidence_summary', 'finance_tax_dossier_readiness', 'finance_working_capital_commentary', 'finance_costing_allocation_note', 'finance_inventory_health_commentary', 'finance_statement_variance_commentary', 'finance_opening_invoice_draft', 'finance_advance_settle', 'finance_intake_classify', 'finance_cash_forecast_explain', 'finance_budget_alert', 'finance_recurring_sales_brief', 'finance_document_request_assist', 'finance_vat_late_explain', 'finance_vat_working_explain', 'finance_bank_match_explain', 'finance_bank_line_account', 'finance_marketplace_line', 'finance_marketplace_fee_note', 'finance_marketplace_proposal_note', 'finance_original_difference_note', 'finance_supplier_payable_line', 'finance_misa_check_line', 'finance_misa_amis_blocker_notes', 'finance_stock_surplus_explain', 'finance_stock_costing_explain', 'finance_stock_transfer_suggest', 'finance_stock_expiry_alert', 'finance_marketplace_stock_anomaly', 'finance_pos_draft_memo', 'meetings_transcribe', 'meetings_summary', 'meetings_live_summary', 'meetings_translate', 'meetings_ask', 'meetings_adherence', 'meetings_assignee', 'meetings_brief', 'meetings_brief_daily', 'meetings_digest', 'meetings_chapters', 'meetings_title', 'meetings_commitments', 'meetings_open_points', 'meetings_open_focus', 'meetings_customer_voice', 'meetings_decision_conflict', 'meetings_pay_promise', 'meetings_procedure', 'meetings_catch_up', 'meetings_chat_recap', 'meetings_notes_minutes', 'meetings_sales_insight', 'meetings_label_suggest', 'meetings_word_lookalikes', 'meetings_speaker_guess', 'meetings_followup_words', 'meetings_reminder_words', 'meetings_followup_note', 'meetings_followup_reply', 'meetings_quote_check', 'meetings_portal_update_draft', 'projects_weekly_status', 'projects_okr_delivery_brief', 'projects_cash_gap_brief', 'projects_retainer_advisor', 'projects_portfolio_margin_audit', 'projects_retainer_month_end_brief', 'projects_handover_client_summary', 'projects_handover_retro_draft', 'projects_bulk_triage_suggest', 'projects_expense_cost_audit', 'projects_time_billing_audit', 'projects_change_order_draft', 'projects_work_order_audit', 'projects_cost_control_audit', 'projects_boq_advisor', 'projects_warranty_advisor', 'projects_proof_advisor', 'projects_site_log_advisor', 'projects_subcontract_advisor', 'projects_material_receipt_advisor', 'projects_punch_handover_advisor', 'projects_equipment_advisor', 'projects_drawing_advisor', 'projects_import_assist', 'projects_voice_capture', 'projects_mobile_daily_brief', 'projects_sop_advisor', 'projects_crm_kickoff_plan', 'projects_messenger_thread_actions', 'projects_cycle_summary', 'projects_tasks_from_note', 'projects_tasks_from_source', 'projects_kickoff_from_note', 'projects_roadmap_dedupe', 'projects_roadmap_changelog_draft', 'projects_roadmap_signal_match', 'projects_triage_assist', 'projects_issue_triage_suggest', 'projects_github_pr_summary', 'projects_github_issue_match', 'projects_workload_rebalance_assist', 'projects_delivery_insights', 'projects_automation_rule_draft', 'projects_automation_vy_suggest', 'projects_goal_checkin_draft', 'projects_custom_fields_schema_suggest', 'projects_custom_fields_fill_suggest', 'projects_meta_fields_schema_suggest', 'projects_comms_thread_digest', 'projects_comms_decision_note_draft', 'projects_comms_blocker_summary', 'projects_portal_status_draft', 'projects_portal_feedback_digest', 'projects_portal_reply_draft', 'projects_portal_doc_reminder_draft', 'projects_esign_handoff_draft', 'projects_client_delivery_brief', 'projects_schedule_risk_assist', 'notes_summary', 'notes_todo_suggest', 'notes_todo_plan', 'notes_organize', 'wiki_sop_audit', 'sign_field_propose', 'sign_clause_summary', 'sign_acceptance_draft', 'sign_version_diff', 'sign_contract_draft', 'sign_obligation_extract', 'sign_vault_qa', 'sign_playbook_check', 'sign_kyc_check', 'sign_packet_consistency', 'sign_template_prefill', 'sign_addendum_draft', 'sign_logic_suggest', 'sign_post_seal_draft', 'sign_audit_readiness', 'sign_negotiation_assist', 'sign_bulk_list_check', 'sign_approval_brief', 'sign_invite_draft', 'sign_intake_check', 'sign_folder_suggest', 'sign_renewal_brief', 'sign_template_field_suggest', 'sign_attachment_checklist_check', 'sign_signature_kit_check', 'sign_pipeline_pulse_brief', 'sign_installment_extract', 'sign_installment_reminder_draft', 'sign_vy_ops_dispatch', 'meetings_deal_update', 'kernel_unattributed', 'meetings_template_suggest', 'meetings_share_check', 'meetings_project_status', 'projects_portal_cash_csat_draft', 'projects_portal_notification_draft', 'vy_calendar_schedule', 'finance_expense_keyword_normalize', 'finance_vy_ly_dispatch', 'vy_routine_synthesize', 'vy_routine_draft_parse', 'flows_classify', 'flows_extract', 'flows_summarize', 'flows_draft'] as const;

// This month's AI use by feature and by agent (#2382): the meter's ledger, numbers only. Owners and admins.
export function AiUse({ agents }: { agents: Agent[] }) {
  const t = useTranslations('agents');
  const tu = useTranslations('aiUsagePage');
  const tf = useTranslations('aiMeter.features');
  const f = useFormat();
  const report = useQuery(orpc.ai.usage.queryOptions());
  // A feature a newer server added keeps its key until the app has a name for it.
  const feature = (key: string) => {
    const name = key.replace('.', '_');
    return (AI_FEATURE_NAMES as readonly string[]).includes(name) ? tf(name as (typeof AI_FEATURE_NAMES)[number]) : key;
  };
  const formatCost = (amount: string) => (report.data?.currency ? `${f.aiAmount(amount)} ${report.data.currency}` : f.aiAmount(amount));
  return (
    <section className="space-y-4" data-testid="ai-use">
      <div>
        <h2 className="text-sm font-semibold text-foreground">{t('aiUseTitle')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('aiUseHint')}</p>
      </div>
      {report.isPending ? (
        <TableSkeleton columns={4} rows={3} />
      ) : report.error ? (
        <LoadError error={report.error} refetch={report.refetch} isFetching={report.isFetching} />
      ) : (
        <>
          <StatStrip columns={3}>
            <StatCard label={tu('statSpent')} value={formatCost(report.data.spent)} />
            <StatCard label={tu('statCalls')} value={f.number(report.data.calls)} />
            <StatCard label={tu('statReset')} value={f.date(report.data.resetAt)} />
          </StatStrip>
          {!report.data.aiOn ? (
            <p className="text-xs text-muted-foreground" data-testid="ai-use-off">
              {t('aiUseOff')}
            </p>
          ) : (
            <AiMeter />
          )}
          <p className="sr-only" data-testid="ai-use-total">
            {t('aiUseTotal', { spent: formatCost(report.data.spent), calls: report.data.calls, date: f.date(report.data.resetAt) })}
          </p>
          {report.data.byFeature.length === 0 ? (
            <Empty title={t('aiUseEmpty')} />
          ) : (
            <DataTable head={[t('colFeature'), t('colCalls'), t('colTokens'), t('colCost')]}>
              {report.data.byFeature.map((row) => (
                <TableRow key={row.feature} data-testid="ai-use-feature">
                  <TableCell>{feature(row.feature)}</TableCell>
                  <TableCell className="tabular-nums">{f.number(row.calls)}</TableCell>
                  <TableCell className="tabular-nums">
                    {f.number(row.inputTokens)} / {f.number(row.outputTokens)}
                  </TableCell>
                  <TableCell className="tabular-nums">{formatCost(row.cost)}</TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
          {report.data.byAgent.length > 0 && (
            <>
              <h3 className="mt-4 mb-2 text-xs font-semibold text-foreground">{t('byAgentTitle')}</h3>
              <DataTable head={[t('colAiAgent'), t('colCalls'), t('colCost')]}>
                {report.data.byAgent.map((row) => (
                  <TableRow key={row.agentId} data-testid="ai-use-agent">
                    <TableCell>{agents.find((a) => a.id === row.agentId)?.displayName ?? row.name ?? row.agentId}</TableCell>
                    <TableCell className="tabular-nums">{f.number(row.calls)}</TableCell>
                    <TableCell className="tabular-nums">{formatCost(row.cost)}</TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </>
          )}
        </>
      )}
    </section>
  );
}

export function Budgets({ agents, perms }: { agents: Agent[]; perms: AgentPermissions }) {
  const t = useTranslations('agents');
  const moduleName = useModuleName();
  const f = useFormat();
  const budgets = useQuery(orpc.agents.budgets.queryOptions());
  const needsUsageCurrency = budgets.data !== undefined && budgets.data.length === 0;
  const aiUsage = useQuery({ ...orpc.ai.usage.queryOptions(), enabled: needsUsageCurrency });
  const currencyKnown = Boolean(budgets.data?.length) || aiUsage.data !== undefined;
  const deploymentCurrency = budgets.data?.[0]?.currency ?? aiUsage.data?.currency ?? null;
  const targetText = (scope: string, target: string) =>
    scope === 'org' ? t('scope.org') : scope === 'module' ? t('scopeModule', { module: moduleName(target) }) : t('scopeAgent', { name: agents.find((a) => a.id === target)?.displayName ?? target });
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold text-foreground">{t('budgetsTitle')}</h2>
      <p className="mt-1 mb-3 text-xs text-muted-foreground">{t('budgetsHint')}</p>
      {budgets.isPending ? (
        <TableSkeleton columns={4} rows={3} />
      ) : budgets.error ? (
        <LoadError error={budgets.error} refetch={budgets.refetch} isFetching={budgets.isFetching} />
      ) : budgets.data.length === 0 ? (
        <Empty title={t('noBudgets')} />
      ) : (
        <DataTable head={[t('colScope'), t('colLimit'), t('colSpent'), t('colUsage')]}>
          {budgets.data.map((b) => {
            const usage = budgetUsage(b.spent, b.monthlyLimit, b.warnPercent);
            const rowUnit = b.currency ?? deploymentCurrency ?? t('budgetUnitDefault');
            return (
              <TableRow key={b.id} data-testid="budget-row">
                <TableCell>{targetText(b.scope, b.target)}</TableCell>
                <TableCell className="tabular-nums">
                  {f.aiAmount(b.monthlyLimit)}{' '}
                  <span data-testid="budget-row-unit" className="text-xs font-medium text-muted-foreground">
                    {rowUnit}
                  </span>{' '}
                  <span className="text-xs text-subtle-foreground">({b.hardStop ? t('hardStop') : t('softLimit')})</span>
                </TableCell>
                <TableCell className="tabular-nums">
                  {f.aiAmount(b.spent)} <span className="text-xs text-muted-foreground">{rowUnit}</span>
                </TableCell>
                <TableCell>
                  <Badge variant={usage.state === 'spent' ? 'destructive' : usage.state === 'warn' ? 'warning' : 'success'}>
                    {t('usage', { percent: String(usage.percent) })} {t(`usageState.${usage.state}`)}
                  </Badge>
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
      {perms.manage && needsUsageCurrency && aiUsage.error && (
        <div className="mt-3">
          <LoadError error={aiUsage.error} refetch={aiUsage.refetch} isFetching={aiUsage.isFetching} />
        </div>
      )}
      {perms.manage && <BudgetForm agents={agents} currency={deploymentCurrency} ready={currencyKnown} />}
    </section>
  );
}

type CoworkerRoleKey = 'gm' | 'finance' | 'financeAndHr' | 'sales' | 'marketing';

function coworkerRoleKey(key: ActiveCoworkerKey, modules: readonly string[]): CoworkerRoleKey {
  if (key === 'finance') return modules.includes('hr') ? 'financeAndHr' : 'finance';
  return key;
}

type CoworkerDescKey = 'gm' | 'financeOnly' | 'financeAndHr' | 'sales' | 'marketingSocial' | 'marketingAds' | 'marketingBoth';

function coworkerDescKey(key: ActiveCoworkerKey, modules: readonly string[]): CoworkerDescKey {
  if (key === 'gm') return 'gm';
  if (key === 'finance') return modules.includes('hr') ? 'financeAndHr' : 'financeOnly';
  if (key === 'sales') return 'sales';
  const hasSocial = modules.includes('social');
  const hasAds = modules.includes('ads');
  if (hasSocial && hasAds) return 'marketingBoth';
  return hasSocial ? 'marketingSocial' : 'marketingAds';
}

function resolveCoworkerWorkspacePath(
  key: ActiveCoworkerKey,
  coveredModules: readonly string[],
  isManager: boolean,
  isHrMember: boolean,
): '/$slug/vy' | '/$slug/accounting' | '/$slug/hr/employees' | '/$slug/hr/my' | '/$slug/social/inbox' | '/$slug/deals' | '/$slug/social' | '/$slug/ads' | null {
  if (key === 'gm') return '/$slug/vy';
  if (key === 'finance') {
    if (coveredModules.includes('finance')) return '/$slug/accounting';
    if (coveredModules.includes('hr')) {
      if (isManager) return '/$slug/hr/employees';
      return isHrMember ? '/$slug/hr/my' : null;
    }
    return null;
  }
  if (key === 'sales') {
    if (coveredModules.includes('social')) return '/$slug/social/inbox';
    if (coveredModules.includes('crm')) return '/$slug/deals';
    return null;
  }
  if (coveredModules.includes('social')) return '/$slug/social';
  if (coveredModules.includes('ads')) return '/$slug/ads';
  return null;
}

function CoworkerTeam({
  agents,
  templateModules,
  killSwitches,
  budgetsEnabled,
  canConfigure,
  hrMember,
}: {
  agents: Agent[];
  templateModules: ReadonlyMap<string, string>;
  killSwitches: KillSwitch[];
  budgetsEnabled: boolean;
  canConfigure: boolean;
  hrMember: boolean;
}) {
  const t = useTranslations('agents');
  const f = useFormat();
  const moduleName = useModuleName();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  useModulesVersion();
  const modules = installedModules();
  const budgets = useQuery({ ...orpc.agents.budgets.queryOptions(), enabled: budgetsEnabled });
  const me = useQuery({ ...orpc.me.get.queryOptions(), enabled: Boolean(slug) });
  const orgId = slug ? (me.data?.orgs.find((o) => o.slug === slug)?.orgId ?? '') : '';
  const entitlementsQuery = useQuery({
    queryKey: ['coworker-chat', 'coworkers', orgId],
    queryFn: ({ signal }) => listCoworkers({ orgId, orgSlug: slug ?? '', signal }),
    enabled: orgId !== '',
    retry: false,
  });
  const entitlementsByKey = useMemo(() => {
    const map = new Map<string, CoworkerEntitlementView>();
    for (const item of entitlementsQuery.data?.coworkers ?? []) {
      map.set(item.coworkerKey, item);
    }
    return map;
  }, [entitlementsQuery.data]);
  const provisioningEnabled = entitlementsQuery.data?.provisioningEnabled === true;

  const coworkers = activeCoworkers({
    modules,
    agents,
    templateModules,
    killSwitches,
    budgets: budgetsEnabled ? budgets.data : undefined,
  });

  const scrollToEntitlements = () => {
    if (typeof document === 'undefined') return;
    const section = document.getElementById('coworker-entitlements');
    if (section && typeof section.scrollIntoView === 'function') {
      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      section.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
    }
  };

  return (
    <section className="mb-8" data-testid="coworkers-section">
      <h2 className="text-sm font-semibold text-foreground">{t('teamTitle')}</h2>
      <p className="mt-1 mb-4 text-xs text-muted-foreground">{t('teamHint')}</p>
      <ul className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        {coworkers.map((c) => {
          const usage = c.budget ? budgetUsage(c.budget.spent, c.budget.monthlyLimit, c.budget.warnPercent) : null;
          const gatewayEnabled = entitlementsQuery.data?.enabled === true;
          const entitlement = gatewayEnabled ? entitlementsByKey.get(c.key) : undefined;
          const liveEntitlement = gatewayEnabled
            ? entitlementState(entitlement, provisioningEnabled)
            : null;
          const scopeBadges =
            c.key === 'gm'
              ? [t('coworkerScopeCore')]
              : c.coveredModules.filter((m) => m !== 'kernel').map((m) => moduleName(m));
          const workspacePath = slug ? resolveCoworkerWorkspacePath(c.key, c.coveredModules, canConfigure, hrMember) : null;
          const monogram = c.name.trim().slice(0, 2).toUpperCase();
          const barWidth = usage ? Math.min(100, Math.max(0, usage.percent)) : 0;

          return (
            <li key={c.key}>
              <Card
                className="flex h-full flex-col justify-between gap-3 p-4"
                data-testid="coworker-card"
                data-coworker-key={c.key}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        aria-hidden="true"
                        className={
                          c.key === 'gm'
                            ? 'flex size-10 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-sm font-semibold text-primary'
                            : 'flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-sm font-semibold text-foreground'
                        }
                      >
                        {monogram}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {slug ? (
                            <Link
                              to="/$slug/agents/$agentKey"
                              params={{ slug, agentKey: c.key }}
                              className="font-semibold text-foreground hover:underline"
                            >
                              {c.name}
                            </Link>
                          ) : (
                            <span className="font-semibold text-foreground">{c.name}</span>
                          )}
                          <Badge variant="secondary">{t('aiBadge')}</Badge>
                          {c.stopState === 'stopped' ? (
                            <Badge variant="destructive">{t('coworkerStoppedBadge')}</Badge>
                          ) : c.stopState === 'partial' ? (
                            <Badge variant="warning">{t('coworkerPartialStopBadge')}</Badge>
                          ) : entitlementsQuery.data !== undefined ? (
                            liveEntitlement === 'off' ? (
                              <Badge variant="outline">{t('coworkerStatusOff')}</Badge>
                            ) : liveEntitlement === 'suspended' ? (
                              <Badge variant="warning">{t('coworkerStatusPaused')}</Badge>
                            ) : liveEntitlement === 'preparing' ? (
                              <Badge variant="warning">{t('entitlements.status.preparing')}</Badge>
                            ) : (
                              <Badge variant="success">{t('coworkerStatusActive')}</Badge>
                            )
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-xs font-medium text-subtle-foreground">
                          {t(`coworkerRole.${coworkerRoleKey(c.key, c.coveredModules)}`)}
                        </p>
                      </div>
                    </div>
                  </div>

                  <p className="text-xs leading-5 text-muted-foreground">
                    {t(`coworkerDesc.${coworkerDescKey(c.key, c.coveredModules)}`)}
                  </p>

                  {scopeBadges.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {scopeBadges.map((label) => (
                        <Badge key={label} variant="outline" className="text-xs font-normal">
                          {label}
                        </Badge>
                      ))}
                    </div>
                  )}

                  {budgetsEnabled && budgets.data !== undefined && (
                    <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2">
                      <p
                        className={`text-xs ${
                          usage?.state === 'spent'
                            ? 'text-destructive'
                            : usage?.state === 'warn'
                              ? 'text-warning'
                              : 'text-subtle-foreground'
                        }`}
                      >
                        {c.budget && usage
                          ? t(c.budget.scope === 'org' ? 'coworkerBudgetOrg' : 'coworkerBudgetDedicated', {
                              spent: f.aiAmount(c.budget.spent),
                              limit: `${f.aiAmount(c.budget.monthlyLimit)} ${c.budget.currency ?? t('budgetUnitDefault')}`,
                              percent: String(usage.percent),
                            })
                          : t('coworkerBudgetNone')}
                      </p>
                      {c.budget && usage && (
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                          <div
                            className={
                              usage.state === 'spent'
                                ? 'h-full rounded-full bg-destructive'
                                : usage.state === 'warn'
                                  ? 'h-full rounded-full bg-warning'
                                  : 'h-full rounded-full bg-primary'
                            }
                            style={{ width: `${barWidth}%` }}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {(workspacePath || slug || canConfigure) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {workspacePath && slug && (
                        <Link
                          to={workspacePath}
                          params={{ slug }}
                          data-testid={`coworker-open-${c.key}`}
                          className={`${buttonVariants({ variant: c.key === 'gm' ? 'default' : 'outline', size: 'sm' })} min-h-11 md:min-h-8`}
                        >
                          {c.key === 'gm' ? t('coworkerOpenGm', { name: c.name }) : t('coworkerOpenWorkspace')}
                        </Link>
                      )}
                      {slug && (
                        <Link
                          to="/$slug/agents/$agentKey"
                          params={{ slug, agentKey: c.key }}
                          data-testid={`coworker-profile-${c.key}`}
                          className={`${buttonVariants({ variant: 'outline', size: 'sm' })} min-h-11 md:min-h-8`}
                        >
                          {t('coworkerViewProfile')}
                        </Link>
                      )}
                    </div>
                    {canConfigure && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid={`coworker-configure-${c.key}`}
                        aria-label={t('coworkerConfigureAria', { name: c.name })}
                        onClick={scrollToEntitlements}
                        className="min-h-11 md:min-h-8"
                      >
                        {t('coworkerConfigure')}
                      </Button>
                    )}
                  </div>
                )}
              </Card>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// The link from the AI team to the connections of other AI tools (lean nav F8, #4798). Its own component, so the screen needs the router only where the link shows.
function AiConnectionsLink() {
  const t = useTranslations('nav');
  const { slug } = useParams({ strict: false }) as { slug: string };
  return (
    <Link to="/$slug/ai-connections" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'lg' })} data-testid="agents-ai-connections-link">
      {t('aiConnections')}
    </Link>
  );
}

export function AgentsPage() {
  const t = useTranslations('agents');
  const org = useQuery(orpc.org.get.queryOptions());
  const chart = useQuery(orpc.chart.get.queryOptions());
  const perms = agentPermissions(org.data?.role);
  const members: Member[] = org.data?.members ?? [];
  // The role each template fills: an agent can only hold a position of its template's role (the server answers
  // AGENT_ROLE_MISMATCH otherwise). Shared with the templates list, which asks for the same query.
  const templates = useQuery(orpc.chart.templates.queryOptions());
  const templateRoles = useMemo(() => new Map((templates.data ?? []).map((tpl) => [tpl.key, tpl.roleKey])), [templates.data]);
  const templateModules = useMemo(() => new Map((templates.data ?? []).map((tpl) => [tpl.key, tpl.module])), [templates.data]);
  const templateTitles = useMemo(() => new Map((templates.data ?? []).map((tpl) => [tpl.key, tpl.title])), [templates.data]);
  // The org's legal entities, which only owners and admins read (#1763): with one entity the screen shows no scope.
  const legalEntities = useQuery({ ...orpc.legalEntities.list.queryOptions(), enabled: perms.manage });
  // Owners only, whatever another screen left in the cache (Settings reads the same list for admins).
  const entities: Entity[] = perms.manage && (legalEntities.data?.length ?? 0) > 1 ? (legalEntities.data ?? []) : [];
  // Until the list is known, an owner's create and install wait: a failed or pending list is not a single entity.
  const entitiesReady = !perms.manage || legalEntities.data !== undefined;
  // Kết nối AI is no menu item since lean nav F8 (#4798), and Settings > Kết nối shows only where finance or sign runs: this link keeps it one click away for every org, under the deployment's MCP rule.
  const showAiConnections = aiConnectionsVisible(getConfig().mcpEnabled);

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          showAiConnections || perms.stop ? (
            <div className="flex flex-wrap items-center gap-2">
              {showAiConnections && <AiConnectionsLink />}
              {perms.stop && <StopAi />}
            </div>
          ) : undefined
        }
      />
      {chart.isPending ? (
        <ListSkeleton />
      ) : chart.error ? (
        <LoadError error={chart.error} refetch={chart.refetch} isFetching={chart.isFetching} />
      ) : (
        <>
          <KillSwitches switches={chart.data.killSwitches} agents={chart.data.agents} perms={perms} />
          {perms.manage && legalEntities.error && (
            <div className="flex flex-wrap items-center gap-2">
              <ErrorText>{errorMessage(legalEntities.error)}</ErrorText>
              <Button size="sm" variant="outline" disabled={legalEntities.isFetching} onClick={() => void legalEntities.refetch()}>
                {t('leScopeRetry')}
              </Button>
            </div>
          )}
          <Tabs defaultValue="coworkers" className="gap-5">
            <TabsList variant="line" className="w-full justify-start border-b border-border pb-1">
              <TabsTrigger value="coworkers" className="flex-none px-3">
                {t('tabs.coworkers')}
              </TabsTrigger>
              <TabsTrigger value="chart" className="flex-none px-3">
                {t('tabs.chart')}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="coworkers" keepMounted className="space-y-6">
              <CoworkerTeam
                agents={chart.data.agents}
                templateModules={templateModules}
                killSwitches={chart.data.killSwitches}
                budgetsEnabled={perms.budgets}
                canConfigure={perms.stop}
                hrMember={org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member'}
              />
              {/* Owners and admins (the server's rule for the entitlement command); `manage` is owners only. */}
              {perms.stop && <CoworkerEntitlements />}
            </TabsContent>
            <TabsContent value="chart" keepMounted className="space-y-6">
              {perms.manage && <p className="text-xs text-muted-foreground">{t('manageHint')}</p>}
              <section>
                <h2 className="mb-3 text-sm font-semibold text-foreground">{t('chart')}</h2>
                <Card className="mb-3 gap-1 p-3">
                  <span className="text-xs text-subtle-foreground">{t('root')}</span>
                  <span className="text-sm text-foreground">{chart.data.root.map((o) => o.displayName ?? o.email ?? o.userId).join(', ')}</span>
                </Card>
                {chart.data.positions.length === 0 ? (
                  <Empty title={t('noPositions')} hint={t('noPositionsHint')} />
                ) : (
                  <ul className="space-y-2 border-l border-border pl-4">
                    {chartTree(chart.data.positions).map((node) => (
                      <PositionNode key={node.position.id} node={node} ctx={{ members, agents: chart.data.agents, positions: chart.data.positions, templateRoles, perms, entities }} />
                    ))}
                  </ul>
                )}
                {perms.manage && (
                  <AddPosition positions={chart.data.positions} templates={templates.data ?? []} entities={entities} entitiesReady={entitiesReady} />
                )}
              </section>
              <section>
                <h2 className="mb-3 text-sm font-semibold text-foreground">{t('agentsTitle')}</h2>
                {chart.data.agents.length === 0 ? (
                  <Empty title={t('noAgents')} />
                ) : (
                  <DataTable head={[t('colAgent'), t('colTemplate'), t('colStatus'), t('colMaxRisk'), t('colDailyCap'), '']}>
                    {chart.data.agents.map((a) => (
                      // Keyed on the saved values, so the row's inputs start again from the server's answer.
                      <AgentRow
                        key={`${a.id}:${a.status}:${a.maxRisk}:${a.dailyRunCap}`}
                        agent={a}
                        templateTitle={templateTitles.get(a.templateKey)}
                        perms={perms}
                      />
                    ))}
                  </DataTable>
                )}
              </section>
              <Templates perms={perms} entities={entities} entitiesReady={entitiesReady} />
            </TabsContent>
          </Tabs>
        </>
      )}
    </PageCanvas>
  );
}
