// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3k (#9593, Refs #4889):
// post-recording minutes template switcher (built-in + org custom + templateId invariant),
// visibility and readers access control (org/private/attendees, add/remove, recorder self-removal guard),
// safe recorder-only meeting delete (confirmation guard, offline cache & React Query eviction),
// contract schema sync, i18n parity, and MeetingSettingsCard source hygiene/accessibility checks.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator, MESSAGES } from '../src/i18n.ts';
import {
  addMeetingReader,
  deleteMeeting,
  loadMeetingOrgMembers,
  loadMeetingOrgTemplates,
  removeMeetingReader,
  setMeetingSummaryTemplate,
} from '../src/screens/meetings/actions.ts';
import { createMeetingsCache, evictMeetingFromSnapshot } from '../src/screens/meetings/cache.ts';
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  buildMeetingReaderEntries,
  buildSetTemplatePayload,
  builtInSummaryTemplateLabelKey,
  canDeleteMeeting,
  canManageMeetingReaders,
  canSwitchMeetingTemplate,
  evictDeletedMeetingQueries,
  filterActiveOrgTemplates,
  isBuiltInTemplateActive,
  listAddableReaderCandidates,
  resolveActiveMeetingTemplateLabel,
  resolveMeetingVisibilityMode,
  safeMeetingErrorKey,
  SECTIONS_MAX,
  TEMPLATES_ACTIVE_MAX,
  type MeetingDetail,
  type MeetingListItem,
  type MinutesTemplateView,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

type Cleanup = (() => void) | void;

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: Cleanup;
}

interface PendingEffect {
  idx: number;
  effect: () => Cleanup;
  deps: readonly unknown[] | undefined;
}

interface MemoRecord {
  deps: readonly unknown[] | undefined;
  value: unknown;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

interface AlertButtonArg {
  text?: string;
  style?: string;
  onPress?: () => void;
}

interface AlertOptionsArg {
  cancelable?: boolean;
  onDismiss?: () => void;
}

interface AlertCall {
  title: string;
  message: string;
  buttons: AlertButtonArg[];
  options?: AlertOptionsArg;
}

interface RegisteredOrgTemplatesQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockOrgTemplatesQueryState {
  data: MinutesTemplateView[] | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
        epoch?: number;
      })
    | null;
  refetch: ReturnType<typeof vi.fn>;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const hookDriver = vi.hoisted(() => ({
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  memos: [] as MemoRecord[],
  memoCursor: 0,
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  dirty: false,
}));

const runtimeHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    epoch: 1,
    sessionState: {
      status: 'active',
      serverUrl: 'https://ludy.example',
      orgSlug: 'org-alpha',
    } as SessionState,
    boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
    listeners,
    reportKernelError: vi.fn(),
    client: {} as LudyClient,
    clientFor: vi.fn(() => runtimeHarness.client),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const alertHarness = vi.hoisted(() => ({
  calls: [] as AlertCall[],
  throwNext: false,
  alert: vi.fn(
    (title: string, message: string, buttons?: AlertButtonArg[], options?: AlertOptionsArg) => {
      if (alertHarness.throwNext) {
        alertHarness.throwNext = false;
        throw new Error('alert-unavailable');
      }
      alertHarness.calls.push({
        title,
        message,
        buttons: buttons ?? [],
        ...(options ? { options } : {}),
      });
    },
  ),
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: null as RegisteredOrgTemplatesQuery | null,
  state: {
    data: undefined as MinutesTemplateView[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockOrgTemplatesQueryState,
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const DangerButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator,
    View,
    Text,
    Pressable,
    Badge,
    Banner,
    Body,
    DangerButton,
    SecondaryButton,
    SectionHeading,
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        const next = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
        if (!Object.is(prev, next)) {
          hookDriver.states[idx] = next;
          hookDriver.dirty = true;
        }
      };
      return [hookDriver.states[idx] as S, setState] as const;
    }) as unknown as typeof actual.useState,
    useRef: (<T,>(initialValue?: T) => {
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
      const idx = hookDriver.memoCursor++;
      const existing = hookDriver.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const existing = hookDriver.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
      }
    }) as typeof actual.useEffect,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.state;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (...args: [string, string, AlertButtonArg[]?, AlertOptionsArg?]) =>
      alertHarness.alert(...args),
  },
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: () => runtimeHarness.clientFor(),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
    },
    session: {
      state: () => runtimeHarness.sessionState,
      boundUserId: () => runtimeHarness.boundUserId,
      subscribe: (listener: () => void) => {
        runtimeHarness.listeners.add(listener);
        return () => {
          runtimeHarness.listeners.delete(listener);
        };
      },
      reportKernelError: (err: unknown) => runtimeHarness.reportKernelError(err),
    },
    t: translate,
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  DangerButton: stubComponents.DangerButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>(
    {},
    {
      get: () => ({}),
    },
  ),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
    primaryText: '#ffffff',
    danger: '#dc2626',
    dangerText: '#ffffff',
    warning: '#d97706',
    warningBg: '#fef3c7',
    success: '#16a34a',
    badgeBg: '#e5e7eb',
    badgeText: '#111827',
  }),
}));

const { MeetingSettingsCard } = await import('../src/screens/meetings/MeetingSettingsCard.tsx');

type SettingsCardProps = Parameters<typeof MeetingSettingsCard>[0];
const t = createTranslator('vi');

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_RECORDER = '00000000-0000-4000-8000-000000000101';
const USER_MEMBER_1 = '00000000-0000-4000-8000-000000000102';
const USER_MEMBER_2 = '00000000-0000-4000-8000-000000000103';
const USER_VIEWER = '00000000-0000-4000-8000-000000000104';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const TEMPLATE_1 = '00000000-0000-4000-8000-000000000301';
const TEMPLATE_2 = '00000000-0000-4000-8000-000000000302';
const NOW = 1_764_800_000_000;

interface SafeParseResult {
  success: boolean;
}
interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}
interface ContractExports {
  MEETING_SUMMARY_TEMPLATES: readonly string[];
  TEMPLATES_ACTIVE_MAX: number;
  zMeetingTemplateSet: ContractSchema;
  zMinutesTemplateList: ContractSchema;
  zMeetingReaderAdd: ContractSchema;
  zMeetingReaderRemove: ContractSchema;
  zMeetingRef: ContractSchema;
}

async function loadContract(): Promise<ContractExports> {
  const pkgDir = join(REPO_ROOT, 'packages/kernel-contract');
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, string | { import?: string; default?: string }>;
    main?: string;
  };
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error('Missing package entry in packages/kernel-contract/package.json');
  }
  return (await import(/* @vite-ignore */ pathToFileURL(join(pkgDir, entry)).href)) as ContractExports;
}

function makeTemplateView(over: Partial<MinutesTemplateView> = {}): MinutesTemplateView {
  return {
    id: TEMPLATE_1,
    name: 'Biên bản họp bán hàng',
    sections: [
      { key: 's1', title: 'Tổng quan', hint: 'Summary of sales discussion.' },
      { key: 's2', title: 'Chốt giá', hint: 'Prices and terms agreed.' },
    ],
    archived: false,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    ...over,
  };
}

function makeMeetingListItem(id: string, title: string): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_RECORDER,
    startedAt: '2026-12-10T08:00:00.000Z',
    endedAt: '2026-12-10T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-10',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 1,
    createdAt: '2026-12-10T07:55:00.000Z',
    updatedAt: '2026-12-10T08:35:00.000Z',
    labels: [],
  };
}

function makeMeetingDetail(item: MeetingListItem, over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    ...item,
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_RECORDER,
    consentConfirmedAt: '2026-12-10T08:00:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_MEMBER_1],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...over,
  };
}

function makeOrgMembers(): OrgMemberSummary[] {
  return [
    { userId: USER_RECORDER, displayName: 'An Nguyen', email: 'an@example.test', role: 'owner' },
    { userId: USER_MEMBER_1, displayName: 'Binh Tran', email: 'binh@example.test', role: 'member' },
    { userId: USER_MEMBER_2, displayName: null, email: 'chi@example.test', role: 'admin' },
    { userId: USER_VIEWER, displayName: 'Dung Viewer', email: 'dung@example.test', role: 'viewer' },
  ];
}

function domainError(code: string, status: number): Error & { code: string; status: number } {
  return Object.assign(new Error(code), { code, status });
}

describe('Mobile Meetings Slice 3k template switcher model & actions', () => {
  it('resolves active template labels including built-in, custom copy, and custom null-copy fallback', () => {
    const translateBuiltIn = (code: (typeof BUILT_IN_SUMMARY_TEMPLATES)[number]) =>
      MESSAGES.vi[builtInSummaryTemplateLabelKey(code)];

    expect(BUILT_IN_SUMMARY_TEMPLATES).toEqual([
      'general',
      'briefing',
      'customer',
      'supplier',
      'one_on_one',
    ]);

    expect(
      resolveActiveMeetingTemplateLabel({
        summaryTemplate: 'briefing',
        minutesTemplate: null,
        translateBuiltIn,
      }),
    ).toEqual({
      label: MESSAGES.vi['meetings.record.template.briefing'],
      isCustom: false,
      sectionCount: 4,
    });

    expect(
      resolveActiveMeetingTemplateLabel({
        summaryTemplate: 'custom',
        minutesTemplate: {
          name: '  Biên bản nghiệm thu  ',
          hash: '0123456789abcdef0123456789abcdef',
          sections: [
            { key: 's1', title: 'Hạng mục', hint: 'Items checked.' },
            { key: 's2', title: 'Kết luận', hint: 'Conclusion.' },
          ],
        },
        translateBuiltIn,
      }),
    ).toEqual({
      label: 'Biên bản nghiệm thu',
      isCustom: true,
      sectionCount: 2,
    });

    // Contract fallback: custom without stored copy behaves as general summary.
    expect(
      resolveActiveMeetingTemplateLabel({
        summaryTemplate: 'custom',
        minutesTemplate: null,
        translateBuiltIn,
      }),
    ).toEqual({
      label: MESSAGES.vi['meetings.record.template.general'],
      isCustom: false,
      sectionCount: 0,
    });

    expect(
      isBuiltInTemplateActive({
        summaryTemplate: 'custom',
        minutesTemplate: null,
        candidate: 'general',
      }),
    ).toBe(true);
    expect(
      isBuiltInTemplateActive({
        summaryTemplate: 'custom',
        minutesTemplate: {
          name: 'Custom',
          hash: '0123456789abcdef0123456789abcdef',
          sections: [{ key: 's1', title: 'A', hint: '' }],
        },
        candidate: 'general',
      }),
    ).toBe(false);
  });

  it('filters active org templates (excluding archived, duplicates, invalid IDs) and bounds count', () => {
    const many = Array.from({ length: TEMPLATES_ACTIVE_MAX + 5 }, (_, idx) =>
      makeTemplateView({
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        name: `Template ${idx + 1}`,
      }),
    );
    expect(filterActiveOrgTemplates(many)).toHaveLength(TEMPLATES_ACTIVE_MAX);

    const filtered = filterActiveOrgTemplates([
      makeTemplateView({ id: TEMPLATE_1, name: '  Mẫu A  ', archived: false }),
      makeTemplateView({ id: TEMPLATE_1.toUpperCase(), name: 'Duplicate A', archived: false }),
      makeTemplateView({ id: TEMPLATE_2, name: 'Archived B', archived: true }),
      makeTemplateView({ id: 'not-a-uuid', name: 'Bad ID', archived: false }),
      makeTemplateView({ id: '00000000-0000-4000-8000-000000000399', name: '   ', archived: false }),
    ]);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe(TEMPLATE_1);
    expect(filtered[0]?.name).toBe('Mẫu A');
    expect(filtered[0]?.sections.length).toBeLessThanOrEqual(SECTIONS_MAX);
  });

  it('enforces the exact setTemplate templateId invariant in buildSetTemplatePayload', () => {
    const builtIn = buildSetTemplatePayload({
      meetingId: MEETING_1,
      summaryTemplate: 'customer',
    });
    expect(builtIn).toEqual({
      ok: true,
      payload: { meetingId: MEETING_1, summaryTemplate: 'customer' },
    });
    if (builtIn.ok) {
      expect('templateId' in builtIn.payload).toBe(false);
    }

    // Built-in MUST reject templateId.
    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'customer',
        templateId: TEMPLATE_1,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    // Custom MUST require valid UUID templateId.
    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
        templateId: 'bad-id',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
        templateId: `  ${TEMPLATE_1}  `,
      }),
    ).toEqual({
      ok: true,
      payload: { meetingId: MEETING_1, summaryTemplate: 'custom', templateId: TEMPLATE_1 },
    });

    expect(
      buildSetTemplatePayload({
        meetingId: 'not-a-uuid',
        summaryTemplate: 'general',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('guards loadMeetingOrgTemplates and setMeetingSummaryTemplate for offline, viewer, non-recorder, and server errors', async () => {
    const sentCalls: Array<Record<string, unknown>> = [];
    let listCalls = 0;
    const kernelErrors: unknown[] = [];

    const client = {
      meetings: {
        template: {
          list: async () => {
            listCalls += 1;
            return {
              templates: [
                makeTemplateView({ id: TEMPLATE_1, name: 'Active Sales', archived: false }),
                makeTemplateView({ id: TEMPLATE_2, name: 'Archived Old', archived: true }),
              ],
            };
          },
        },
        setTemplate: async (payload: Record<string, unknown>) => {
          sentCalls.push(payload);
          return {
            meetingId: String(payload.meetingId),
            summaryTemplate: payload.summaryTemplate as 'general',
          };
        },
      },
    } as unknown as LudyClient;

    expect(
      canSwitchMeetingTemplate({ isRecorder: true, role: 'member', isReadOnly: false }),
    ).toBe(true);
    expect(
      canSwitchMeetingTemplate({ isRecorder: true, role: 'viewer', isReadOnly: false }),
    ).toBe(false);
    expect(
      canSwitchMeetingTemplate({ isRecorder: false, role: 'owner', isReadOnly: false }),
    ).toBe(false);
    expect(
      canSwitchMeetingTemplate({ isRecorder: true, role: 'owner', isReadOnly: true }),
    ).toBe(false);

    // Offline / viewer / non-recorder blocks never call server.
    expect(
      await loadMeetingOrgTemplates({ client, isOffline: true }, { isRecorder: true, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingOrgTemplates({ client }, { isRecorder: true, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingOrgTemplates({ client }, { isRecorder: false, role: 'owner' }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(listCalls).toBe(0);

    // Active recorder loads only active org templates.
    const loaded = await loadMeetingOrgTemplates({ client }, { isRecorder: true, role: 'owner' });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.map((x) => x.id)).toEqual([TEMPLATE_1]);
    }

    // setMeetingSummaryTemplate guards & valid calls.
    expect(
      await setMeetingSummaryTemplate(
        { client, isOffline: true },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await setMeetingSummaryTemplate(
        { client },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await setMeetingSummaryTemplate(
        { client },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: false, role: 'admin' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await setMeetingSummaryTemplate(
        { client },
        { meetingId: MEETING_1, summaryTemplate: 'custom', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(sentCalls).toHaveLength(0);

    const okBuiltIn = await setMeetingSummaryTemplate(
      { client },
      { meetingId: MEETING_1, summaryTemplate: 'supplier', isRecorder: true, role: 'member' },
    );
    expect(okBuiltIn).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, summaryTemplate: 'supplier' },
    });
    expect(sentCalls[0]).toEqual({ meetingId: MEETING_1, summaryTemplate: 'supplier' });
    expect('templateId' in (sentCalls[0] ?? {})).toBe(false);

    const okCustom = await setMeetingSummaryTemplate(
      { client },
      {
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
        templateId: TEMPLATE_1,
        isRecorder: true,
        role: 'member',
      },
    );
    expect(okCustom).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, summaryTemplate: 'custom' },
    });
    expect(sentCalls[1]).toEqual({
      meetingId: MEETING_1,
      summaryTemplate: 'custom',
      templateId: TEMPLATE_1,
    });

    // Server error mappings.
    const failingClient = (err: unknown) =>
      ({
        meetings: {
          setTemplate: async () => {
            throw err;
          },
        },
      }) as unknown as LudyClient;

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('MINUTES_TEMPLATE_ARCHIVED', 409)) },
        {
          meetingId: MEETING_1,
          summaryTemplate: 'custom',
          templateId: TEMPLATE_2,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'minutes-template-archived', code: 'MINUTES_TEMPLATE_ARCHIVED' });

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('MINUTES_TEMPLATE_NOT_FOUND', 404)) },
        {
          meetingId: MEETING_1,
          summaryTemplate: 'custom',
          templateId: TEMPLATE_2,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({
      ok: false,
      reason: 'minutes-template-not-found',
      code: 'MINUTES_TEMPLATE_NOT_FOUND',
    });

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('TEMPLATE_LOCKED', 409)) },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'template-locked', code: 'TEMPLATE_LOCKED' });

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('MEETING_NOT_FOUND', 404)) },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'not-found', code: 'MEETING_NOT_FOUND' });

    const stepUpErr = domainError('STEP_UP_REQUIRED', 403);
    expect(
      await setMeetingSummaryTemplate(
        {
          client: failingClient(stepUpErr),
          onKernelError: (e) => kernelErrors.push(e),
        },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrors).toEqual([stepUpErr]);
  });
});

describe('Mobile Meetings Slice 3k visibility & readers access control', () => {
  it('resolves visibility modes, deduplicates reader entries with recorder protected, and filters addable non-viewer candidates', () => {
    expect(resolveMeetingVisibilityMode('org')).toBe('org');
    expect(resolveMeetingVisibilityMode('private')).toBe('private');
    expect(resolveMeetingVisibilityMode('attendees')).toBe('attendees');
    expect(resolveMeetingVisibilityMode(undefined)).toBe('attendees');

    expect(
      canManageMeetingReaders({ visibility: 'attendees', isRecorder: true, role: 'member' }),
    ).toBe(true);
    expect(
      canManageMeetingReaders({ visibility: 'org', isRecorder: true, role: 'owner' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({ visibility: 'private', isRecorder: true, role: 'owner' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({ visibility: 'attendees', isRecorder: false, role: 'owner' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({ visibility: 'attendees', isRecorder: true, role: 'viewer' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({
        visibility: 'attendees',
        isRecorder: true,
        role: 'member',
        isReadOnly: true,
      }),
    ).toBe(false);

    const members = makeOrgMembers();
    const entries = buildMeetingReaderEntries({
      recorderUserId: USER_RECORDER,
      readers: [USER_RECORDER.toUpperCase(), USER_MEMBER_1, USER_MEMBER_1.toUpperCase(), 'bad-id'],
      members,
      unknownMemberLabel: 'Thành viên cuộc họp',
      canRemoveNonRecorder: true,
    });

    expect(entries).toEqual([
      {
        userId: USER_RECORDER,
        displayName: 'An Nguyen',
        isRecorder: true,
        canRemove: false,
      },
      {
        userId: USER_MEMBER_1,
        displayName: 'Binh Tran',
        isRecorder: false,
        canRemove: true,
      },
    ]);

    const readOnlyEntries = buildMeetingReaderEntries({
      recorderUserId: USER_RECORDER,
      readers: [USER_MEMBER_1],
      members,
      unknownMemberLabel: 'Meeting member',
      canRemoveNonRecorder: false,
    });
    expect(readOnlyEntries.every((e) => e.canRemove === false)).toBe(true);

    // Addable candidates exclude recorder, existing readers, and viewers; fallback to email when displayName is null.
    const candidates = listAddableReaderCandidates({
      recorderUserId: USER_RECORDER,
      readers: [USER_MEMBER_1],
      members,
      unknownMemberLabel: 'Meeting member',
    });
    expect(candidates).toEqual([
      {
        userId: USER_MEMBER_2,
        displayName: 'chi@example.test',
        role: 'admin',
      },
    ]);
  });

  it('guards addMeetingReader and removeMeetingReader including recorder self-removal protection', async () => {
    const addedCalls: Array<{ meetingId: string; userId: string }> = [];
    const removedCalls: Array<{ meetingId: string; userId: string }> = [];

    const client = {
      meetings: {
        readers: {
          add: async (input: { meetingId: string; userId: string }) => {
            addedCalls.push(input);
            return input;
          },
          remove: async (input: { meetingId: string; userId: string }) => {
            removedCalls.push(input);
            return input;
          },
        },
      },
    } as unknown as LudyClient;

    // Add guards.
    expect(
      await addMeetingReader(
        { client, isOffline: true },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'viewer',
        },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: false,
          role: 'owner',
        },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'org',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'not-attendees-visibility' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          existingReaders: [USER_MEMBER_1.toUpperCase()],
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'reader-already-added' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_RECORDER,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'reader-already-added' });
    expect(addedCalls).toHaveLength(0);

    // Valid add.
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          existingReaders: [USER_MEMBER_1],
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, userId: USER_MEMBER_2 } });
    expect(addedCalls).toEqual([{ meetingId: MEETING_1, userId: USER_MEMBER_2 }]);

    // Server INVALID_READER maps to reader-ineligible.
    const invalidReaderClient = {
      meetings: {
        readers: {
          add: async () => {
            throw domainError('INVALID_READER', 400);
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await addMeetingReader(
        { client: invalidReaderClient },
        {
          meetingId: MEETING_1,
          userId: USER_VIEWER,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'reader-ineligible', code: 'INVALID_READER' });

    // Remove guards: unconfirmed, recorder self-removal, non-attendees, viewer, non-recorder.
    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: false,
        },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_RECORDER.toUpperCase(),
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'cannot-remove-recorder' });

    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'private',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'not-attendees-visibility' });
    expect(removedCalls).toHaveLength(0);

    // Valid confirmed non-recorder remove.
    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: true,
        },
      ),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, userId: USER_MEMBER_1 } });
    expect(removedCalls).toEqual([{ meetingId: MEETING_1, userId: USER_MEMBER_1 }]);

    // loadMeetingOrgMembers preserves default non-recorder block while allowing opt-in attendees lookup for non-viewers.
    const orgClient = {
      org: { get: async () => ({ members: makeOrgMembers() }) },
    } as unknown as LudyClient;
    expect(await loadMeetingOrgMembers({ client: orgClient }, { role: 'member', isRecorder: false })).toEqual([]);
    expect(
      await loadMeetingOrgMembers(
        { client: orgClient },
        { role: 'member', isRecorder: false, includeNonRecorder: true },
      ),
    ).toHaveLength(4);
    expect(
      await loadMeetingOrgMembers(
        { client: orgClient },
        { role: 'viewer', isRecorder: false, includeNonRecorder: true },
      ),
    ).toEqual([]);
  });
});

describe('Mobile Meetings Slice 3k safe meeting delete & cache eviction', () => {
  it('enforces recorder-only, non-viewer, confirmation, and error handling without ever calling ownerDelete', async () => {
    const deleteCalls: string[] = [];
    let ownerDeleteCalls = 0;
    const kernelErrors: unknown[] = [];

    const client = {
      meetings: {
        delete: async (input: { meetingId: string }) => {
          deleteCalls.push(input.meetingId);
          return { meetingId: input.meetingId, shredded: true };
        },
        ownerDelete: async () => {
          ownerDeleteCalls += 1;
          return { meetingId: MEETING_1, shredded: true };
        },
      },
    } as unknown as LudyClient;

    expect(canDeleteMeeting({ isRecorder: true, role: 'member' })).toBe(true);
    expect(canDeleteMeeting({ isRecorder: false, role: 'owner' })).toBe(false);
    expect(canDeleteMeeting({ isRecorder: true, role: 'viewer' })).toBe(false);
    expect(canDeleteMeeting({ isRecorder: true, role: 'owner', isReadOnly: true })).toBe(false);
    expect(canDeleteMeeting({ isRecorder: true, role: 'owner', accessRevoked: true })).toBe(false);

    expect(
      await deleteMeeting(
        { client, isOffline: true },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'viewer', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: false, role: 'owner', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: 'not-a-uuid', isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(deleteCalls).toEqual([]);

    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, shredded: true } });
    expect(deleteCalls).toEqual([MEETING_1]);
    expect(ownerDeleteCalls).toBe(0);

    // Step-up and auth errors forward to onKernelError.
    const mfaErr = domainError('MFA_REQUIRED', 403);
    const mfaClient = {
      meetings: {
        delete: async () => {
          throw mfaErr;
        },
      },
    } as unknown as LudyClient;
    expect(
      await deleteMeeting(
        { client: mfaClient, onKernelError: (e) => kernelErrors.push(e) },
        { meetingId: MEETING_1, isRecorder: true, role: 'owner', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrors).toEqual([mfaErr]);

    const notFoundClient = {
      meetings: {
        delete: async () => {
          throw domainError('MEETING_NOT_FOUND', 404);
        },
      },
    } as unknown as LudyClient;
    expect(
      await deleteMeeting(
        { client: notFoundClient },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'not-found', code: 'MEETING_NOT_FOUND' });
  });

  it('evicts the deleted meeting from org-scoped offline cache and TanStack Query caches without touching siblings or other orgs', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(MEETING_1, 'Cuộc họp nháp cần xóa');
    const m2 = makeMeetingListItem(MEETING_2, 'Cuộc họp giữ lại');

    await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      savedAt: NOW,
      items: [m1, m2],
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      savedAt: NOW + 1000,
      meeting: makeMeetingDetail(m1),
      results: null,
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      savedAt: NOW + 2000,
      meeting: makeMeetingDetail(m2),
      results: null,
    });

    // Evict with uppercase UUID to verify case-insensitive snapshot eviction.
    await cache.evictMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      meetingId: MEETING_1.toUpperCase(),
    });

    const loaded = await cache.load(SERVER, ORG_A, USER_RECORDER);
    expect(loaded?.meetings.map((m) => m.id)).toEqual([MEETING_2]);
    expect(loaded?.details[MEETING_1]).toBeUndefined();
    expect(loaded?.details[MEETING_2]?.meeting.title).toBe('Cuộc họp giữ lại');

    expect(evictMeetingFromSnapshot(null, MEETING_1)).toBeNull();

    // Verify TanStack Query eviction.
    const qc = new QueryClient();
    qc.setQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'transcript', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'summary-status', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'minutes-link', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'list', SERVER, ORG_A, USER_RECORDER], { pages: [] });
    qc.setQueryData(['meetings', 'open-actions', SERVER, ORG_A, USER_RECORDER], { pages: [] });
    qc.setQueryData(['meetings', 'prep', SERVER, ORG_A, USER_RECORDER], { items: [] });
    qc.setQueryData(['meetings', 'agenda', SERVER, ORG_A, USER_RECORDER], { events: [] });
    // Sibling meeting in same org and another org / server must stay untouched.
    qc.setQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_2], { keep: true });
    qc.setQueryData(['meetings', 'list', SERVER, ORG_B, USER_RECORDER], { keep: 'orgB' });
    qc.setQueryData(['meetings', 'detail', OTHER_SERVER, ORG_A, USER_RECORDER, MEETING_1], {
      keep: 'otherServer',
    });

    evictDeletedMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1.toUpperCase(),
    });

    expect(qc.getQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'transcript', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'summary-status', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'minutes-link', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'list', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'open-actions', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'prep', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'agenda', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_2])).toEqual({
      keep: true,
    });
    expect(qc.getQueryData(['meetings', 'list', SERVER, ORG_B, USER_RECORDER])).toEqual({
      keep: 'orgB',
    });
    expect(
      qc.getQueryData(['meetings', 'detail', OTHER_SERVER, ORG_A, USER_RECORDER, MEETING_1]),
    ).toEqual({ keep: 'otherServer' });
  });
});

describe('Mobile Meetings Slice 3k contract sync, i18n parity, and UI hygiene/a11y', () => {
  it('matches @ludy/kernel-contract schemas for setTemplate, template.list, readers.add/remove, and delete', async () => {
    const contract = await loadContract();

    expect([...BUILT_IN_SUMMARY_TEMPLATES]).toEqual([...contract.MEETING_SUMMARY_TEMPLATES]);
    expect(TEMPLATES_ACTIVE_MAX).toBe(contract.TEMPLATES_ACTIVE_MAX);
    expect(contract.zMinutesTemplateList.safeParse({}).success).toBe(true);

    const builtIn = buildSetTemplatePayload({ meetingId: MEETING_1, summaryTemplate: 'one_on_one' });
    expect(builtIn.ok).toBe(true);
    if (builtIn.ok) {
      expect(contract.zMeetingTemplateSet.safeParse(builtIn.payload).success).toBe(true);
    }

    const custom = buildSetTemplatePayload({
      meetingId: MEETING_1,
      summaryTemplate: 'custom',
      templateId: TEMPLATE_1,
    });
    expect(custom.ok).toBe(true);
    if (custom.ok) {
      expect(contract.zMeetingTemplateSet.safeParse(custom.payload).success).toBe(true);
    }

    expect(
      contract.zMeetingTemplateSet.safeParse({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
      }).success,
    ).toBe(false);
    expect(
      contract.zMeetingTemplateSet.safeParse({
        meetingId: MEETING_1,
        summaryTemplate: 'general',
        templateId: TEMPLATE_1,
      }).success,
    ).toBe(false);

    expect(
      contract.zMeetingReaderAdd.safeParse({ meetingId: MEETING_1, userId: USER_MEMBER_2 }).success,
    ).toBe(true);
    expect(
      contract.zMeetingReaderRemove.safeParse({ meetingId: MEETING_1, userId: USER_MEMBER_1 })
        .success,
    ).toBe(true);
    expect(contract.zMeetingRef.safeParse({ meetingId: MEETING_1 }).success).toBe(true);
  });

  it('maps every new failure reason to non-empty VI and EN copy without em/en dashes', () => {
    const newReasons = [
      'minutes-template-not-found',
      'minutes-template-archived',
      'template-locked',
      'reader-ineligible',
      'reader-already-added',
      'cannot-remove-recorder',
      'not-attendees-visibility',
    ] as const;

    for (const reason of newReasons) {
      const key = safeMeetingErrorKey(reason);
      expect(MESSAGES.vi[key].trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.en[key].trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.vi[key], `vi:${key}`).not.toMatch(/[—–]/);
      expect(MESSAGES.en[key], `en:${key}`).not.toMatch(/[—–]/);
    }
  });

  it('verifies MeetingSettingsCard source hygiene, SPDX header, Alert confirmations, accessibility, and no ownerDelete', () => {
    const source = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingSettingsCard.tsx'),
      'utf8',
    );
    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(source).not.toMatch(/[—–]/);
    expect(source).not.toContain('ownerDelete');
    expect(source).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(source).toContain('Alert.alert(');
    expect(source).toContain('cancelable: true');
    expect(source).toContain('onDismiss:');
    expect(source).toContain('confirmAlertOpenRef');
    expect(source).toContain('alertSeqRef');
    expect(source).toContain('requestSeqRef');
    expect(source).toContain('onScopeRevokedRef');
    expect(source).toContain('session.boundUserId()');
    expect(source).toContain('minHeight: 48');
    expect(source).toContain('accessibilityRole="button"');
    expect(source).toContain('accessibilityLabel={');
    expect(source).toContain('accessibilityState={{');
    expect(source).toContain('isSameTenantEpoch(');
    expect(source).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/);
    // Never write ref.current during render; always sync inside useEffect.
    expect(source).not.toMatch(/^\s{2}\w+Ref\.current\s*=/m);
    // Never issue unscoped meetings.list invalidations without userId.
    expect(source).not.toContain("['meetings', 'list', serverUrl, orgSlug]");
  });
});

function findElementsByType(
  node: ReactNode,
  component: unknown,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    if (cur.type === component) {
      out.push(cur as ReactElement<Record<string, unknown>>);
    }
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findButtonByA11y(
  node: ReactNode,
  component: unknown,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
}

function findBodyText(node: ReactNode, text: string): boolean {
  return findElementsByType(node, stubComponents.Body).some((el) => el.props['children'] === text);
}

function createSettingsCardDriver() {
  let latestProps: SettingsCardProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: SettingsCardProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MeetingSettingsCard(props);
    latestTree = tree;

    const pending = hookDriver.pendingEffects.splice(0);
    for (const item of pending) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
    return tree;
  }

  function render(props: SettingsCardProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('MeetingSettingsCard exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    return latestTree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 24; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
    }
    return latestTree;
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') {
        record.cleanup();
      }
    }
    hookDriver.effects = [];
  }

  return {
    render,
    flushDirty,
    settle,
    unmount,
    tree: () => latestTree,
  };
}

function makeFakeSettingsClient(overrides: Partial<{
  listTemplates: () => Promise<{ templates: MinutesTemplateView[] }>;
  setTemplate: (input: Record<string, unknown>) => Promise<{ meetingId: string; summaryTemplate: string }>;
  addReader: (input: { meetingId: string; userId: string }) => Promise<{ meetingId: string; userId: string }>;
  removeReader: (input: { meetingId: string; userId: string }) => Promise<{ meetingId: string; userId: string }>;
  deleteMeeting: (input: { meetingId: string }) => Promise<{ meetingId: string; shredded: boolean }>;
}> = {}): LudyClient {
  return {
    meetings: {
      template: {
        list: overrides.listTemplates ?? (async () => ({ templates: [makeTemplateView()] })),
      },
      setTemplate:
        overrides.setTemplate ??
        (async (input: Record<string, unknown>) => ({
          meetingId: String(input['meetingId']),
          summaryTemplate: String(input['summaryTemplate']),
        })),
      readers: {
        add:
          overrides.addReader ??
          (async (input: { meetingId: string; userId: string }) => input),
        remove:
          overrides.removeReader ??
          (async (input: { meetingId: string; userId: string }) => input),
      },
      delete:
        overrides.deleteMeeting ??
        (async (input: { meetingId: string }) => ({ meetingId: input.meetingId, shredded: true })),
    },
  } as unknown as LudyClient;
}

function makeSettingsCardProps(overrides: Partial<SettingsCardProps> = {}): SettingsCardProps {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần 51',
    visibility: 'attendees',
    summaryTemplate: 'general',
    minutesTemplate: null,
    recorderUserId: USER_RECORDER,
    readers: [USER_MEMBER_1],
    orgMembers: makeOrgMembers(),
    orgMembersLoading: false,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_RECORDER,
    role: 'owner',
    isRecorder: true,
    isReadOnly: false,
    isDetailPending: false,
    hasLiveDetail: true,
    onRefreshMeeting: vi.fn(async () => true),
    onMeetingDeleted: vi.fn(async () => undefined),
    onScopeRevoked: vi.fn(),
    onMeetingNotFound: vi.fn(),
    ...overrides,
  };
}

function resetCardHarness(client?: LudyClient) {
  queryHarness.qc?.clear();
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;

  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_RECORDER;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.client = client ?? makeFakeSettingsClient();
  runtimeHarness.clientFor.mockClear();

  alertHarness.calls = [];
  alertHarness.throwNext = false;
  alertHarness.alert.mockClear();

  queryHarness.qc = new QueryClient();
  queryHarness.registered = null;
  queryHarness.state = {
    data: [makeTemplateView()],
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };
}

describe('MeetingSettingsCard hardening regressions (#10163)', () => {
  let activeDriver: ReturnType<typeof createSettingsCardDriver> | null = null;
  let unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections = [];
    process.on('unhandledRejection', onUnhandledRejection);
    resetCardHarness();
  });

  afterEach(async () => {
    activeDriver?.unmount();
    activeDriver = null;
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off('unhandledRejection', onUnhandledRejection);
    expect(unhandledRejections).toEqual([]);
  });

  it('enforces session.boundUserId() in orgTemplatesQuery and in-flight mutations on same-org user switch', async () => {
    const listDeferred = createDeferred<{ templates: MinutesTemplateView[] }>();
    const setTemplateDeferred = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    const deleteDeferred = createDeferred<{ meetingId: string; shredded: boolean }>();

    resetCardHarness(
      makeFakeSettingsClient({
        listTemplates: () => listDeferred.promise,
        setTemplate: () => setTemplateDeferred.promise,
        deleteMeeting: () => deleteDeferred.promise,
      }),
    );

    const onRefreshMeeting = vi.fn(async () => true);
    const onMeetingDeleted = vi.fn(async () => undefined);
    const onScopeRevoked = vi.fn();
    const detailKey = ['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_1] as const;
    queryHarness.qc.setQueryData(detailKey, {
      meeting: { id: MEETING_1, summaryTemplate: 'general', minutesTemplate: null },
    });

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps({
      onRefreshMeeting,
      onMeetingDeleted,
      onScopeRevoked,
    });
    driver.render(props);

    // 1) orgTemplatesQuery.queryFn rejects with 'stale-session' when boundUserId switches on same org.
    const registered = queryHarness.registered;
    expect(registered).not.toBeNull();
    const queryPromise = registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.boundUserId = USER_MEMBER_1;
    listDeferred.resolve({ templates: [makeTemplateView()] });
    await expect(queryPromise).rejects.toThrow('stale-session');

    // Restore bound user to test in-flight built-in template switch + same-org user switch.
    runtimeHarness.boundUserId = USER_RECORDER;
    const changeBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.template.changeA11y', {
        name: t('meetings.record.template.general'),
      }),
    );
    expect(changeBtn).toBeDefined();
    (changeBtn!.props['onPress'] as () => void)();
    driver.flushDirty();

    const briefingBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    );
    expect(briefingBtn).toBeDefined();
    (briefingBtn!.props['onPress'] as () => void)();
    driver.flushDirty();

    // Switch bound user on the SAME org without firing session.subscribe to prove isSameTenantSessionEpoch blocks commit.
    runtimeHarness.boundUserId = USER_MEMBER_1;
    setTemplateDeferred.resolve({ meetingId: MEETING_1, summaryTemplate: 'briefing' });
    await driver.settle();

    expect(onRefreshMeeting).not.toHaveBeenCalled();
    expect(queryHarness.qc.getQueryData(detailKey)).toEqual({
      meeting: { id: MEETING_1, summaryTemplate: 'general', minutesTemplate: null },
    });

    // Also verify deleteMeeting callback (which uses isSameTenantSessionEpoch) is blocked on same-org user switch.
    runtimeHarness.boundUserId = USER_RECORDER;
    driver.render(props);
    const deleteBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.DangerButton,
      t('meetings.detail.settings.delete.buttonA11y', { title: props.meetingTitle }),
    );
    expect(deleteBtn).toBeDefined();
    (deleteBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(1);
    const confirmDelete = alertHarness.calls[0]?.buttons[1];
    confirmDelete?.onPress?.();
    driver.flushDirty();

    runtimeHarness.boundUserId = USER_MEMBER_1;
    deleteDeferred.resolve({ meetingId: MEETING_1, shredded: true });
    await driver.settle();

    expect(onMeetingDeleted).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();
  });

  it('prevents stacked Alert.alert dialogs on double-tap and releases lock on Cancel, onDismiss, throw, revocation, and stale confirm', async () => {
    const removeCalls: Array<{ meetingId: string; userId: string }> = [];
    const deleteCalls: Array<{ meetingId: string }> = [];

    resetCardHarness(
      makeFakeSettingsClient({
        removeReader: async (input) => {
          removeCalls.push(input);
          return input;
        },
        deleteMeeting: async (input) => {
          deleteCalls.push(input);
          return { meetingId: input.meetingId, shredded: true };
        },
      }),
    );

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps();
    driver.render(props);

    const removeA11y = t('meetings.detail.settings.readers.removeA11y', { name: 'Binh Tran' });
    const deleteA11y = t('meetings.detail.settings.delete.buttonA11y', {
      title: props.meetingTitle,
    });

    const getRemoveBtn = () =>
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, removeA11y);
    const getDeleteBtn = () =>
      findButtonByA11y(driver.tree(), stubComponents.DangerButton, deleteA11y);

    // Rapid double-tap on Remove Reader + cross-tap Delete Meeting opens only ONE alert.
    (getRemoveBtn()!.props['onPress'] as () => void)();
    (getRemoveBtn()!.props['onPress'] as () => void)();
    (getDeleteBtn()!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(1);
    expect(alertHarness.calls[0]?.options?.cancelable).toBe(true);
    expect(typeof alertHarness.calls[0]?.options?.onDismiss).toBe('function');

    // Cancel releases lock and marks that alert handled so late confirm cannot fire.
    alertHarness.calls[0]?.buttons[0]?.onPress?.();
    alertHarness.calls[0]?.buttons[1]?.onPress?.();
    await driver.settle();
    expect(removeCalls).toEqual([]);

    // Rapid double-tap on Delete Meeting opens only ONE alert; onDismiss releases lock.
    (getDeleteBtn()!.props['onPress'] as () => void)();
    (getDeleteBtn()!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(2);
    alertHarness.calls[1]?.options?.onDismiss?.();
    alertHarness.calls[1]?.buttons[1]?.onPress?.();
    await driver.settle();
    expect(deleteCalls).toEqual([]);

    // Synchronous throw from Alert.alert releases confirmAlertOpenRef so next tap succeeds.
    alertHarness.throwNext = true;
    (getRemoveBtn()!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(2);
    (getRemoveBtn()!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(3);

    // Session revocation invalidates the open alert and releases confirmAlertOpenRef.
    const staleAlertCall = alertHarness.calls[2];
    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    // Recover session and open a fresh Delete alert; old alert dismiss/confirm must NOT execute or unlock new alert.
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    (getDeleteBtn()!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(4);

    // Stale Remove alert's confirm & dismiss must be completely ignored and must NOT unlock the active Delete alert.
    staleAlertCall?.buttons[1]?.onPress?.();
    staleAlertCall?.options?.onDismiss?.();
    await driver.settle();
    expect(removeCalls).toEqual([]);

    // Active Delete alert lock is still held, so another tap cannot stack a 5th alert.
    (getDeleteBtn()!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(4);

    // Confirming the active Delete alert executes exactly once.
    alertHarness.calls[3]?.buttons[1]?.onPress?.();
    await driver.settle();
    expect(deleteCalls).toEqual([{ meetingId: MEETING_1 }]);

    // Stale Alert confirm is also ignored if permissions drop (e.g. visibility -> org) while the alert is open.
    (getRemoveBtn()!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(5);
    driver.render(makeSettingsCardProps({ visibility: 'org' }));
    alertHarness.calls[4]?.buttons[1]?.onPress?.();
    await driver.settle();
    expect(removeCalls).toEqual([]);
  });

  it('resets busy locks and pickers on session revocation and isolates superseded request finally cleanup via requestSeqRef', async () => {
    const reqA = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    const reqB = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    let setCalls = 0;

    resetCardHarness(
      makeFakeSettingsClient({
        setTemplate: () => {
          setCalls += 1;
          return setCalls === 1 ? reqA.promise : reqB.promise;
        },
      }),
    );

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps();
    driver.render(props);

    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });
    const addReaderA11y = t('meetings.detail.settings.readers.addA11y');
    const briefingA11y = t('meetings.detail.settings.template.selectA11y', {
      name: t('meetings.record.template.briefing'),
    });
    const customerA11y = t('meetings.detail.settings.template.selectA11y', {
      name: t('meetings.record.template.customer'),
    });

    // Open both pickers and start Request A (briefing).
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, addReaderA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();

    (findButtonByA11y(driver.tree(), stubComponents.Pressable, briefingA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();

    expect(
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)?.props[
        'busy'
      ],
    ).toBe(true);

    // Revoke session (readOnly = true) -> immediately closes pickers, clears busy state, and unlocks actingRef.
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    const changeBtnAfterRevoke = findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      changeTemplateA11y,
    );
    expect(changeBtnAfterRevoke?.props['busy']).toBe(false);
    expect(changeBtnAfterRevoke?.props['expanded']).toBe(false);
    expect(
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, addReaderA11y)?.props[
        'expanded'
      ],
    ).toBe(false);

    // Recover session on the SAME scope and start Request B (customer).
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(driver.tree(), stubComponents.Pressable, customerA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();

    expect(setCalls).toBe(2);
    expect(
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)?.props[
        'busy'
      ],
    ).toBe(true);

    // Now superseded Request A resolves -> MUST NOT unlock actingRef or clear Request B's busy state!
    reqA.resolve({ meetingId: MEETING_1, summaryTemplate: 'briefing' });
    await driver.settle();

    expect(
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)?.props[
        'busy'
      ],
    ).toBe(true);
    // Attempting a 3rd mutation while Request B is still running must be blocked by actingRef.
    (findButtonByA11y(driver.tree(), stubComponents.Pressable, briefingA11y)!.props[
      'onPress'
    ] as () => void)();
    expect(setCalls).toBe(2);

    // Request B resolves -> unlocks cleanly and shows customer success feedback.
    reqB.resolve({ meetingId: MEETING_1, summaryTemplate: 'customer' });
    await driver.settle();

    expect(
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)?.props[
        'busy'
      ],
    ).toBe(false);
    expect(
      findBodyText(
        driver.tree(),
        t('meetings.detail.settings.template.updatedSuccess', {
          name: t('meetings.record.template.customer'),
        }),
      ),
    ).toBe(true);
  });

  it('scopes all four meetings.list invalidations by userId without touching another user in the same org', async () => {
    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps();
    driver.render(props);

    const user1ListKey = ['meetings', 'list', SERVER, ORG_A, USER_RECORDER] as const;
    const user2ListKey = ['meetings', 'list', SERVER, ORG_A, USER_MEMBER_1] as const;
    queryHarness.qc.setQueryData(user1ListKey, { pages: [] });
    queryHarness.qc.setQueryData(user2ListKey, { pages: [] });

    const invalidateSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');

    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });

    // 1) Built-in template switch
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    )!.props['onPress'] as () => void)();
    await driver.settle();

    // 2) Custom org template switch
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', { name: 'Biên bản họp bán hàng' }),
    )!.props['onPress'] as () => void)();
    await driver.settle();

    // 3) Add reader
    (findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.addA11y'),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.readers.addCandidateA11y', { name: 'chi@example.test' }),
    )!.props['onPress'] as () => void)();
    await driver.settle();

    // 4) Remove reader
    (findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.removeA11y', { name: 'Binh Tran' }),
    )!.props['onPress'] as () => void)();
    alertHarness.calls[0]?.buttons[1]?.onPress?.();
    await driver.settle();

    const listInvalidations = invalidateSpy.mock.calls
      .map((args) => args[0]?.queryKey)
      .filter((key): key is readonly unknown[] => Array.isArray(key) && key[1] === 'list');

    expect(listInvalidations).toEqual([
      ['meetings', 'list', SERVER, ORG_A, USER_RECORDER],
      ['meetings', 'list', SERVER, ORG_A, USER_RECORDER],
      ['meetings', 'list', SERVER, ORG_A, USER_RECORDER],
      ['meetings', 'list', SERVER, ORG_A, USER_RECORDER],
    ]);
    expect(queryHarness.qc.getQueryState(user1ListKey)?.isInvalidated).toBe(true);
    expect(queryHarness.qc.getQueryState(user2ListKey)?.isInvalidated).toBe(false);
  });

  it('stabilizes onScopeRevoked via ref and verifies isSameTenantSessionEpoch before firing on orgTemplatesQuery errors', () => {
    const revokedA = vi.fn();
    const revokedB = vi.fn();
    const driver = createSettingsCardDriver();
    activeDriver = driver;

    const authErr = Object.assign(new Error('auth'), { reason: 'auth', epoch: 1 });

    // Stale boundUserId blocks onScopeRevoked even when orgTemplatesQuery has an auth error.
    runtimeHarness.boundUserId = USER_MEMBER_1;
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: authErr,
    };
    driver.render(makeSettingsCardProps({ onScopeRevoked: revokedA }));
    expect(revokedA).not.toHaveBeenCalled();

    // Stale epoch also blocks onScopeRevoked.
    const authErrEpoch1 = Object.assign(new Error('auth-epoch-1'), { reason: 'auth', epoch: 1 });
    runtimeHarness.boundUserId = USER_RECORDER;
    runtimeHarness.epoch = 2;
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: authErrEpoch1,
    };
    driver.render(makeSettingsCardProps({ onScopeRevoked: revokedA }));
    expect(revokedA).not.toHaveBeenCalled();

    // Matching epoch and boundUserId fires onScopeRevoked once; unstable callback identity must not re-fire.
    runtimeHarness.epoch = 1;
    const moduleDisabledErr = Object.assign(new Error('module-disabled'), {
      reason: 'module-disabled',
      epoch: 1,
    });
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: moduleDisabledErr,
    };
    driver.render(makeSettingsCardProps({ onScopeRevoked: revokedA }));
    expect(revokedA).toHaveBeenCalledTimes(1);

    driver.render(makeSettingsCardProps({ onScopeRevoked: revokedB }));
    expect(revokedA).toHaveBeenCalledTimes(1);
    expect(revokedB).not.toHaveBeenCalled();
  });

  it('resets locks and ignores late callbacks across scope change and unmount', async () => {
    const reqDeferred = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    resetCardHarness(
      makeFakeSettingsClient({
        setTemplate: () => reqDeferred.promise,
      }),
    );

    const onRefreshMeeting = vi.fn(async () => true);
    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps({ onRefreshMeeting });
    driver.render(props);

    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();

    // Switching meeting scope clears busy state and bumps requestSeqRef so late resolution is ignored.
    driver.render(makeSettingsCardProps({ meetingId: MEETING_2, onRefreshMeeting }));
    expect(
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)?.props[
        'busy'
      ],
    ).toBe(false);

    // Open a destructive alert on MEETING_2, then unmount: late confirm must be ignored.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.DangerButton,
      t('meetings.detail.settings.delete.buttonA11y', { title: props.meetingTitle }),
    )!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(1);
    driver.unmount();

    alertHarness.calls[0]?.buttons[1]?.onPress?.();
    reqDeferred.resolve({ meetingId: MEETING_1, summaryTemplate: 'briefing' });
    await Promise.resolve();
    await Promise.resolve();

    expect(onRefreshMeeting).not.toHaveBeenCalled();
  });

  it('swallows unexpected rejections from onRefreshMeeting, onMeetingDeleted, and qc.invalidateQueries without unhandled rejections', async () => {
    resetCardHarness(makeFakeSettingsClient());

    const onRefreshMeeting = vi.fn(async () => {
      throw new Error('refresh-boom');
    });
    const onMeetingDeleted = vi.fn(async () => {
      throw new Error('delete-callback-boom');
    });
    vi.spyOn(queryHarness.qc, 'invalidateQueries').mockRejectedValue(new Error('invalidate-boom'));

    const readers = [USER_MEMBER_1];
    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps({
      readers,
      onRefreshMeeting,
      onMeetingDeleted,
    });
    driver.render(props);

    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });

    // 1) Built-in template switch with rejecting onRefreshMeeting + invalidateQueries -> syncPending banner, busy cleared.
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    )!.props['onPress'] as () => void)();
    await driver.settle();
    expect(
      findBodyText(
        driver.tree(),
        t('meetings.detail.settings.template.syncPending', {
          name: t('meetings.record.template.briefing'),
        }),
      ),
    ).toBe(true);
    expect(
      findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)?.props[
        'busy'
      ],
    ).toBe(false);

    // 2) Custom template switch with rejecting onRefreshMeeting + invalidateQueries -> syncPending banner, busy cleared.
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', { name: 'Biên bản họp bán hàng' }),
    )!.props['onPress'] as () => void)();
    await driver.settle();
    expect(
      findBodyText(
        driver.tree(),
        t('meetings.detail.settings.template.syncPending', { name: 'Biên bản họp bán hàng' }),
      ),
    ).toBe(true);

    // 3) Add reader: reader-already-added fires void onRefreshMeeting() with rejection caught.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.addA11y'),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();
    readers.push(USER_MEMBER_2);
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.readers.addCandidateA11y', { name: 'chi@example.test' }),
    )!.props['onPress'] as () => void)();
    await driver.settle();
    expect(
      findBodyText(driver.tree(), t(safeMeetingErrorKey('reader-already-added'))),
    ).toBe(true);

    // 4) Add reader success with rejecting onRefreshMeeting + invalidateQueries.
    readers.pop();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.readers.addCandidateA11y', { name: 'chi@example.test' }),
    )!.props['onPress'] as () => void)();
    await driver.settle();

    // 5) Remove reader success with rejecting onRefreshMeeting + invalidateQueries.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.removeA11y', { name: 'Binh Tran' }),
    )!.props['onPress'] as () => void)();
    alertHarness.calls[0]?.buttons[1]?.onPress?.();
    await driver.settle();

    // 6) Delete meeting success with rejecting onMeetingDeleted.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.DangerButton,
      t('meetings.detail.settings.delete.buttonA11y', { title: props.meetingTitle }),
    )!.props['onPress'] as () => void)();
    alertHarness.calls[1]?.buttons[1]?.onPress?.();
    await driver.settle();

    expect(onRefreshMeeting).toHaveBeenCalledTimes(5);
    expect(onMeetingDeleted).toHaveBeenCalledTimes(1);
    expect(
      findButtonByA11y(
        driver.tree(),
        stubComponents.DangerButton,
        t('meetings.detail.settings.delete.buttonA11y', { title: props.meetingTitle }),
      )?.props['busy'],
    ).toBe(false);
  });
});
