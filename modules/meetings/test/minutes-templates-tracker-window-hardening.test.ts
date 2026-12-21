// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/minutes-templates.ts,
// modules/meetings/src/tracker-count.ts, and modules/meetings/src/ask-window.ts (#11356):
//   1. minutes-templates.ts: bounded minutesTemplateList (.limit), Date|string timestamp serialization,
//      Vietnamese NFC normalization of name/sections, lowercased org advisory lock on create & update,
//      and lowercased templateId normalization on update & archive
//   2. tracker-count.ts: countNeedle infinite-loop fail-closed guards, C0/C1/zero-width/BiDi/lone-surrogate
//      stripping without word-splitting, in-word combining mark (\p{M}) preservation, and word-token-only hasMarks
//   3. ask-window.ts: non-finite startMs early return, corrupt heldAt resilience without aborting paging,
//      case-insensitive (meetingId, segmentId) deduplication, and WINDOW_REACH cap enforcement
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import { TEMPLATES_ACTIVE_MAX, type MeetingSearchHit } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { WINDOW_REACH, pageWithinWindow, type WindowPage } from '../src/ask-window.ts';
import {
  MINUTES_TEMPLATE_LIST_MAX,
  formatMinutesTemplateTimestamp,
  minutesTemplateArchive,
  minutesTemplateCreate,
  minutesTemplateList,
  minutesTemplateLockKey,
  minutesTemplateUpdate,
} from '../src/minutes-templates.ts';
import { countNeedle, hasMarks, lineWords, needleOf } from '../src/tracker-count.ts';

const ORG_ID_UPPER = '00000000-0000-7000-8000-0000000000AA';
const ORG_ID_LOWER = ORG_ID_UPPER.toLowerCase();
const USER_ID = '00000000-0000-7000-8000-000000000101';
const TEMPLATE_ID_UPPER = '00000000-0000-7000-8000-0000000002BB';
const TEMPLATE_ID_LOWER = TEMPLATE_ID_UPPER.toLowerCase();
const FIXED_NOW = new Date('2026-12-21T10:00:00.000Z');

interface MockTemplateRow {
  id: string;
  name: string;
  sections: Array<{ key: string; title: string; hint: string }>;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MockDbState {
  memberRole?: 'owner' | 'admin' | 'member' | 'viewer';
  activeCount?: number;
  nameInUseId?: string | null;
  insertedId?: string;
  existingTemplate?: { sections: Array<{ key: string; title: string; hint: string }>; archived_at: Date | null } | null;
  listRows?: MockTemplateRow[];
}

function createHarness(state: MockDbState = {}, orgId = ORG_ID_UPPER) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '');

        if (normalized.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
          return { rows: [] as R[] };
        }
        if (normalized.includes('ludy_kernel.tenant_member')) {
          events.push('select_role');
          return { rows: [{ role: state.memberRole ?? 'owner' }] as R[] };
        }
        if (normalized.startsWith('insert into ludy_meetings.minutes_template')) {
          events.push('insert_template');
          return { rows: [{ id: state.insertedId ?? TEMPLATE_ID_LOWER }] as R[] };
        }
        if (normalized.startsWith('update ludy_meetings.minutes_template')) {
          events.push('update_template');
          return { rows: [] as R[] };
        }
        if (normalized.includes('from ludy_meetings.minutes_template')) {
          if (normalized.includes('count(*)')) {
            events.push('count_active');
            return { rows: [{ n: String(state.activeCount ?? 0) }] as R[] };
          }
          if (normalized.includes('for update')) {
            events.push('lock_row');
            return { rows: (state.existingTemplate ? [state.existingTemplate] : []) as R[] };
          }
          if (normalized.includes('pg_catalog.normalize')) {
            events.push('check_name_in_use');
            return { rows: (state.nameInUseId ? [{ id: state.nameInUseId }] : []) as R[] };
          }
          events.push('list_templates');
          return { rows: (state.listRows ?? []) as R[] };
        }
        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const baseDriver = new DummyDriver();
  const driver: Driver = {
    ...baseDriver,
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });

  const trx = db as unknown as Transaction<Database>;
  const baseCtx: Record<string, unknown> = {
    orgId,
    actor: { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: state.memberRole ?? 'owner',
    trx,
    now: FIXED_NOW,
    audit: (facts: Record<string, unknown>) => {
      events.push('audit');
      audits.push(facts);
    },
  };

  return {
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
    queries,
    events,
    audits,
    getMaxInFlight: () => maxInFlight,
  };
}

describe('minutes-templates hardening (#11356)', () => {
  it('lowercases orgId in the advisory lock key', () => {
    expect(minutesTemplateLockKey(ORG_ID_UPPER)).toBe(`meetings.minutes_template:${ORG_ID_LOWER}`);
    expect(minutesTemplateLockKey(ORG_ID_LOWER)).toBe(`meetings.minutes_template:${ORG_ID_LOWER}`);
  });

  it('normalizes NFD Vietnamese template names and sections to NFC on create and checks NFC collision under lowercased org lock', async () => {
    const h = createHarness();
    const nfdName = 'Họp tuần'.normalize('NFD');
    const nfdTitle = 'Nội dung chính'.normalize('NFD');
    const nfdHint = 'Ghi rõ quyết định'.normalize('NFD');
    expect(nfdName).not.toBe('Họp tuần');

    const res = await minutesTemplateCreate.handler(h.commandCtx, {
      name: nfdName,
      sections: [{ title: nfdTitle, hint: nfdHint }],
    });

    expect(res).toEqual({ templateId: TEMPLATE_ID_LOWER, archived: false });
    expect(h.getMaxInFlight()).toBe(1);
    expect(h.events).toEqual(['advisory_lock', 'count_active', 'check_name_in_use', 'insert_template', 'audit']);

    const lockQuery = h.queries.find((q) => q.sql.includes('pg_advisory_xact_lock'));
    expect(lockQuery?.parameters).toContain(`meetings.minutes_template:${ORG_ID_LOWER}`);

    const nameQuery = h.queries.find((q) => q.sql.includes('pg_catalog.normalize'));
    expect(nameQuery?.sql).toContain("pg_catalog.lower(pg_catalog.normalize(name, 'NFC')) = pg_catalog.lower(");
    expect(nameQuery?.parameters).toContain('Họp tuần');

    const insertQuery = h.queries.find((q) => q.sql.toLowerCase().startsWith('insert into'));
    expect(insertQuery?.parameters).toContain('Họp tuần');
    const sectionsJson = insertQuery?.parameters.find((p): p is string => typeof p === 'string' && p.startsWith('['));
    expect(sectionsJson).toBe(JSON.stringify([{ key: 's1', title: 'Nội dung chính', hint: 'Ghi rõ quyết định' }]));
    expect(h.audits).toEqual([{ templateId: TEMPLATE_ID_LOWER, sectionCount: 1 }]);
  });

  it('rejects NFC-equivalent duplicate section titles on create before touching the database', async () => {
    const h = createHarness();
    const err = await minutesTemplateCreate
      .handler(h.commandCtx, {
        name: 'Biên bản',
        sections: [
          { title: 'Nội dung'.normalize('NFC'), hint: '' },
          { title: 'Nội dung'.normalize('NFD'), hint: '' },
        ],
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('MINUTES_TEMPLATE_SECTIONS_INVALID');
    expect(h.queries).toHaveLength(0);
  });

  it('rejects create when NFC name collides with an existing active template', async () => {
    const h = createHarness({ nameInUseId: TEMPLATE_ID_LOWER });
    const err = await minutesTemplateCreate
      .handler(h.commandCtx, {
        name: 'Họp tuần'.normalize('NFD'),
        sections: [{ title: 'Mục 1', hint: '' }],
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('MINUTES_TEMPLATE_NAME_TAKEN');
    expect(h.events).toEqual(['advisory_lock', 'count_active', 'check_name_in_use']);
  });

  it('acquires lowercased org advisory lock before FOR UPDATE on update, normalizes templateId and NFC fields', async () => {
    const h = createHarness({
      existingTemplate: {
        sections: [{ key: 's1', title: 'Mục cũ', hint: '' }],
        archived_at: null,
      },
    });
    const nfdName = 'Họp khách hàng'.normalize('NFD');
    const nfdTitle = 'Đánh giá rủi ro'.normalize('NFD');
    const nfdHint = 'Nêu rõ bước tiếp theo'.normalize('NFD');

    expect(minutesTemplateUpdate.target?.({ templateId: TEMPLATE_ID_UPPER, name: nfdName, sections: [{ key: 's1', title: nfdTitle, hint: nfdHint }] })).toEqual({
      type: 'meetings.minutes_template',
      id: TEMPLATE_ID_LOWER,
    });

    const res = await minutesTemplateUpdate.handler(h.commandCtx, {
      templateId: TEMPLATE_ID_UPPER,
      name: nfdName,
      sections: [{ key: 's1', title: nfdTitle, hint: nfdHint }],
    });

    expect(res).toEqual({ templateId: TEMPLATE_ID_LOWER, archived: false });
    expect(h.getMaxInFlight()).toBe(1);
    expect(h.events).toEqual(['advisory_lock', 'lock_row', 'check_name_in_use', 'update_template', 'audit']);

    const lockQuery = h.queries[0];
    expect(lockQuery?.parameters).toContain(`meetings.minutes_template:${ORG_ID_LOWER}`);

    const rowLockQuery = h.queries[1];
    expect(rowLockQuery?.parameters).toContain(TEMPLATE_ID_LOWER);
    expect(rowLockQuery?.parameters).not.toContain(TEMPLATE_ID_UPPER);

    const nameQuery = h.queries[2];
    expect(nameQuery?.parameters).toContain('Họp khách hàng');
    expect(nameQuery?.parameters).toContain(TEMPLATE_ID_LOWER);

    const updateQuery = h.queries[3];
    expect(updateQuery?.parameters).toContain('Họp khách hàng');
    expect(updateQuery?.parameters).toContain(TEMPLATE_ID_LOWER);
    const sectionsJson = updateQuery?.parameters.find((p): p is string => typeof p === 'string' && p.startsWith('['));
    expect(sectionsJson).toBe(JSON.stringify([{ key: 's1', title: 'Đánh giá rủi ro', hint: 'Nêu rõ bước tiếp theo' }]));
    expect(h.audits).toEqual([{ templateId: TEMPLATE_ID_LOWER, sectionCount: 1 }]);
  });

  it('normalizes templateId to lowercase in archive target, queries, audit, and response', async () => {
    const h = createHarness({
      existingTemplate: {
        sections: [{ key: 's1', title: 'Mục 1', hint: '' }],
        archived_at: null,
      },
    });

    expect(minutesTemplateArchive.target?.({ templateId: TEMPLATE_ID_UPPER })).toEqual({
      type: 'meetings.minutes_template',
      id: TEMPLATE_ID_LOWER,
    });

    const res = await minutesTemplateArchive.handler(h.commandCtx, { templateId: TEMPLATE_ID_UPPER });
    expect(res).toEqual({ templateId: TEMPLATE_ID_LOWER, archived: true });
    expect(h.events).toEqual(['lock_row', 'update_template', 'audit']);
    for (const q of h.queries) {
      expect(q.parameters).toContain(TEMPLATE_ID_LOWER);
      expect(q.parameters).not.toContain(TEMPLATE_ID_UPPER);
    }
    expect(h.audits).toEqual([{ templateId: TEMPLATE_ID_LOWER, alreadyArchived: false }]);
  });

  it('bounds minutesTemplateList with deterministic LIMIT and serializes both Date and ISO string timestamps safely', async () => {
    const adminHarness = createHarness({
      memberRole: 'admin',
      listRows: [
        {
          id: TEMPLATE_ID_LOWER,
          name: 'Mẫu hoạt động',
          sections: [{ key: 's1', title: 'Nội dung', hint: '' }],
          archived_at: null,
          created_at: new Date('2026-12-01T08:00:00.000Z'),
          updated_at: '2026-12-02T09:30:00Z',
        },
        {
          id: '00000000-0000-7000-8000-0000000002cc',
          name: 'Mẫu lưu trữ',
          sections: [{ key: 's1', title: 'Tóm tắt', hint: '' }],
          archived_at: '2026-12-10T10:00:00Z',
          created_at: '2026-11-15 07:00:00+00',
          updated_at: new Date('2026-12-10T10:00:00.000Z'),
        },
      ],
    });

    const adminOut = await minutesTemplateList.handler(adminHarness.queryCtx, {});
    expect(adminHarness.getMaxInFlight()).toBe(1);
    expect(adminOut.templates).toEqual([
      {
        id: TEMPLATE_ID_LOWER,
        name: 'Mẫu hoạt động',
        sections: [{ key: 's1', title: 'Nội dung', hint: '' }],
        archived: false,
        createdAt: '2026-12-01T08:00:00.000Z',
        updatedAt: '2026-12-02T09:30:00.000Z',
      },
      {
        id: '00000000-0000-7000-8000-0000000002cc',
        name: 'Mẫu lưu trữ',
        sections: [{ key: 's1', title: 'Tóm tắt', hint: '' }],
        archived: true,
        createdAt: '2026-11-15T07:00:00.000Z',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    ]);
    const adminListSql = adminHarness.queries.find((q) => q.sql.includes('minutes_template'));
    expect(adminListSql?.sql.toLowerCase()).toContain('limit $');
    expect(adminListSql?.parameters).toContain(MINUTES_TEMPLATE_LIST_MAX);
    expect(MINUTES_TEMPLATE_LIST_MAX).toBe(TEMPLATES_ACTIVE_MAX + 200);

    const memberHarness = createHarness({ memberRole: 'member', listRows: [] });
    await minutesTemplateList.handler(memberHarness.queryCtx, {});
    const memberListSql = memberHarness.queries.find((q) => q.sql.includes('minutes_template'));
    expect(memberListSql?.sql.toLowerCase().replaceAll('"', '')).toContain('archived_at is null');
    expect(memberListSql?.sql.toLowerCase()).toContain('limit $');
    expect(memberListSql?.parameters).toContain(TEMPLATES_ACTIVE_MAX);
  });

  it('handles malformed timestamp inputs fail-closed in formatMinutesTemplateTimestamp', () => {
    expect(formatMinutesTemplateTimestamp(new Date(Number.NaN))).toBe('1970-01-01T00:00:00.000Z');
    expect(formatMinutesTemplateTimestamp('not-a-timestamp')).toBe('1970-01-01T00:00:00.000Z');
    expect(formatMinutesTemplateTimestamp('')).toBe('1970-01-01T00:00:00.000Z');
    expect(formatMinutesTemplateTimestamp(null)).toBe('1970-01-01T00:00:00.000Z');
  });
});

describe('tracker-count hardening (#11356)', () => {
  it('fails closed returning 0 in countNeedle for empty, 1-char, malformed, or longer-than-line needles without infinite loop', () => {
    const line = lineWords('giá chiết khấu hợp đồng');
    expect(countNeedle(line, { needle: '', loose: false })).toBe(0);
    expect(countNeedle(line, { needle: ' ', loose: false })).toBe(0);
    expect(countNeedle(line, { needle: 'a', loose: true })).toBe(0);
    expect(countNeedle(line, { needle: '', loose: true })).toBe(0);
    expect(countNeedle(lineWords(''), { needle: ' giá ', loose: false })).toBe(0);
    expect(countNeedle(lineWords(''), { needle: '  ', loose: true })).toBe(0);
    expect(countNeedle(line, { needle: '  ', loose: true })).toBe(0);
    expect(countNeedle(line, null as unknown as { needle: string; loose: boolean })).toBe(0);
    expect(countNeedle(line, { needle: undefined as unknown as string, loose: false })).toBe(0);
  });

  it('strips C0/C1 controls, zero-width/BiDi/format chars, and lone surrogates without splitting Vietnamese words while keeping whitespace breaks', () => {
    const dirtyLine = 'Gi\u200bá hợ\u00adp\u202e\u200c\nđồ\u0000ng\u0007\u0090 chi\ud800ết\udc00\ufeff kh\u2060ấu\tcao';
    expect(lineWords(dirtyLine)).toEqual({
      strict: ' giá hợp đồng chiết khấu cao ',
      loose: ' gia hop dong chiet khau cao ',
    });

    const target = needleOf('hợ\u200bp đồ\u00adng');
    expect(target).toEqual({ needle: ' hợp đồng ', loose: false });
    expect(countNeedle(lineWords(dirtyLine), target!)).toBe(1);

    // An invisible char wedged between a base letter and its combining mark still composes cleanly to NFC.
    expect(lineWords('Gia\u200b\u0301 cao')).toEqual({
      strict: ' giá cao ',
      loose: ' gia cao ',
    });
    expect(needleOf('gia\u200b\u0301')).toEqual({ needle: ' giá ', loose: false });
  });

  it('preserves non-precomposed combining marks inside words so words are never split into spaces', () => {
    // x + U+0301 has no precomposed NFC code point in Unicode.
    const words = lineWords('mã x\u0301y chuẩn');
    expect(words).toEqual({
      strict: ' mã x\u0301y chuẩn ',
      loose: ' ma xy chuan ',
    });
    const strictTarget = needleOf('x\u0301y');
    expect(strictTarget).toEqual({ needle: ' x\u0301y ', loose: false });
    expect(countNeedle(words, strictTarget!)).toBe(1);

    const looseTarget = needleOf('xy');
    expect(looseTarget).toEqual({ needle: ' xy ', loose: true });
    expect(countNeedle(words, looseTarget!)).toBe(1);
  });

  it('computes hasMarks over word tokens only so stray combining marks on punctuation do not disable loose matching', () => {
    expect(hasMarks('gia!\u0301')).toBe(false);
    expect(hasMarks('...\u0301 hop dong?\u0323')).toBe(false);
    expect(hasMarks('!\u0301')).toBe(false);
    expect(hasMarks('giá!\u0301')).toBe(true);
    expect(hasMarks('đối thủ')).toBe(true);

    const target = needleOf('gia!\u0301');
    expect(target).toEqual({ needle: ' gia ', loose: true });
    expect(countNeedle(lineWords('giá, già, giả và gia đình'), target!)).toBe(4);
    expect(needleOf('!\u0301')).toBeNull();
  });
});

describe('ask-window hardening (#11356)', () => {
  const START = Date.parse('2026-11-16T17:00:00.000Z');
  const DAY_MS = 86_400_000;

  const makeHit = (n: number, heldAt: string, opts: { meetingId?: string; segmentId?: string } = {}): MeetingSearchHit => ({
    meetingId: opts.meetingId ?? `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    meetingTitle: `Họp ${n}`,
    heldAt,
    segmentId: opts.segmentId ?? `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    startSeconds: n,
    speakerLabel: 'Lan',
    text: 'chiết khấu',
    stage: 'published',
  });

  it('returns empty immediately without calling readPage when startMs is non-finite', async () => {
    let calls = 0;
    const readPage = async (): Promise<WindowPage> => {
      calls += 1;
      return { hits: [makeHit(1, new Date(START + DAY_MS).toISOString())], hasMore: false };
    };

    for (const badStart of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const out = await pageWithinWindow(readPage, badStart);
      expect(out).toEqual({ hits: [], cut: false });
    }
    expect(calls).toBe(0);
  });

  it('skips corrupt heldAt rows without aborting valid paging across subsequent pages', async () => {
    const pages: WindowPage[] = [
      {
        hits: [
          makeHit(1, new Date(START + 3 * DAY_MS).toISOString()),
          makeHit(2, 'not-a-valid-date'),
          makeHit(3, ''),
        ],
        hasMore: true,
      },
      {
        hits: [
          makeHit(4, new Date(START + 2 * DAY_MS).toISOString()),
        ],
        hasMore: false,
      },
    ];
    const offsets: number[] = [];
    const out = await pageWithinWindow(async (offset) => {
      offsets.push(offset);
      return pages[offsets.length - 1] as WindowPage;
    }, START);

    expect(offsets).toEqual([0, 50]);
    expect(out.cut).toBe(false);
    expect(out.hits.map((h) => h.startSeconds)).toEqual([1, 4]);
  });

  it('deduplicates (meetingId, segmentId) hits case-insensitively across pages', async () => {
    const mUpper = '00000000-0000-4000-8000-0000000000AA';
    const sUpper = '10000000-0000-4000-8000-0000000000BB';
    const pages: WindowPage[] = [
      {
        hits: [
          makeHit(1, new Date(START + 5 * DAY_MS).toISOString(), { meetingId: mUpper, segmentId: sUpper }),
          makeHit(2, new Date(START + 4 * DAY_MS).toISOString(), { meetingId: mUpper.toLowerCase(), segmentId: sUpper.toLowerCase() }),
        ],
        hasMore: true,
      },
      {
        hits: [
          makeHit(3, new Date(START + 3 * DAY_MS).toISOString(), { meetingId: mUpper.toLowerCase(), segmentId: sUpper }),
          makeHit(4, new Date(START + 2 * DAY_MS).toISOString()),
        ],
        hasMore: false,
      },
    ];
    let idx = 0;
    const out = await pageWithinWindow(async () => pages[idx++] as WindowPage, START);

    expect(out.cut).toBe(false);
    expect(out.hits).toHaveLength(2);
    expect(out.hits.map((h) => h.startSeconds)).toEqual([1, 4]);
  });

  it('caps kept hits at WINDOW_REACH even if a single oversized page returns more than WINDOW_REACH hits', async () => {
    const oversized = Array.from({ length: WINDOW_REACH + 25 }, (_, i) => makeHit(i + 1, new Date(START + DAY_MS).toISOString()));
    let reads = 0;
    const out = await pageWithinWindow(async () => {
      reads += 1;
      return { hits: oversized, hasMore: false };
    }, START);

    expect(reads).toBe(1);
    expect(out.hits).toHaveLength(WINDOW_REACH);
    expect(out.cut).toBe(true);
  });

  it('does not mark cut when duplicates follow the WINDOW_REACHth hit on a final page with no additional unique hits', async () => {
    const unique = Array.from({ length: WINDOW_REACH }, (_, i) => makeHit(i + 1, new Date(START + DAY_MS).toISOString()));
    const dupOfFirst = makeHit(999, new Date(START + DAY_MS).toISOString(), {
      meetingId: unique[0]!.meetingId.toUpperCase(),
      segmentId: unique[0]!.segmentId.toUpperCase(),
    });
    const out = await pageWithinWindow(async () => ({ hits: [...unique, dupOfFirst], hasMore: false }), START);

    expect(out.hits).toHaveLength(WINDOW_REACH);
    expect(out.cut).toBe(false);
  });
});
