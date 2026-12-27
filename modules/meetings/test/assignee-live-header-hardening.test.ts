// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of assignee.ts, assignee-match.ts and live-header.ts (#11366): the start of a Vy run is gated and serialized, a said name is read as a person sees it, one person is one id, and a crafted or cut
// container header is refused.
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { AssigneeStatus } from '@ludy/kernel-contract';
import type { CommandContext, QueryContext } from '@ludy/kernel-runtime';
import { matchAssignee, saidNameWords, visibleName, type Person } from '../src/assignee-match.ts';
import {
  ASSIGNEE_FEATURE,
  ASSIGNEE_START_LOCK_PREFIX,
  assertAssigneeVyAllowed,
  assigneeFacts,
  assigneeSaidName,
  assigneeStart,
  assigneeStartLockKey,
  distinctPeople,
} from '../src/assignee.ts';
import { MAX_HEADER_ELEMENTS, liveContainerHeader, livePieceFile } from '../src/live-header.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-0000000001ab';
const LAN_ID = '00000000-0000-7000-8000-0000000002ab';
const MEETING_ID = '00000000-0000-4000-8000-0000000003ab';
const ITEM_ID = '00000000-0000-4000-8000-0000000004ab';
const RUN_ID = '00000000-0000-7000-8000-000000000901';

interface State {
  vyUse: boolean;
  stopped: boolean;
  spent: boolean;
  who: string;
}

function harness(opts: { actor?: QueryContext['actor']; orgId?: string; state?: Partial<State>; onLock?: (state: State) => void } = {}) {
  const state: State = { vyUse: true, stopped: false, spent: false, who: 'anh Tí', ...opts.state };
  const events: string[] = [];
  const locks: unknown[] = [];
  const audits: unknown[] = [];
  const runs: unknown[] = [];
  const answer = (compiled: CompiledQuery): unknown[] => {
    const text = compiled.sql.toLowerCase().replaceAll('"', '');
    if (text.includes('pg_advisory_xact_lock')) {
      events.push('lock');
      locks.push(...compiled.parameters);
      opts.onLock?.(state);
      return [];
    }
    if (text.includes('ctx_vy_use')) {
      events.push('gate');
      return [{ ok: state.vyUse }];
    }
    if (text.includes('global_kill_switch_on')) return [{ stopped: state.stopped }];
    if (text.includes('ai_budget_exhausted')) return [{ spent: state.spent }];
    if (text.includes('member_profiles')) {
      return [
        { user_id: USER_ID, display_name: 'Trần Văn Nam' },
        { user_id: LAN_ID, display_name: '[Sales] Lê Thị Lan' },
      ];
    }
    if (text.includes('ludy_kernel.tenant_member')) return [{ user_id: USER_ID }, { user_id: LAN_ID }];
    if (text.includes('ludy_kernel.position')) return [{ id: ITEM_ID, title: 'Kho', holder_user_id: USER_ID }];
    if (text.includes('ludy_meetings.meeting_reader')) return [];
    if (text.includes('ludy_meetings.action_item')) return [{ meeting_id: MEETING_ID, status: 'suggested', who_drafted: state.who, who_parsed: null }];
    if (text.includes('ludy_meetings.meeting')) return [{ id: MEETING_ID, recorder_user_id: USER_ID.toUpperCase(), text_day: null }];
    return [];
  };
  const conn = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => ({ rows: answer(compiled) as R[] }),
    streamQuery: () => {
      throw new Error('not used');
    },
  } as unknown as DatabaseConnection;
  const driver: Driver = Object.assign(new DummyDriver(), { acquireConnection: async () => conn });
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });
  const ctx = {
    orgId: opts.orgId ?? ORG_ID,
    actor: opts.actor ?? { type: 'user', userId: USER_ID, aal: 'aal1' },
    role: 'owner',
    trx: db as unknown as Transaction<Database>,
    run: async (name: string, input: unknown) => {
      events.push(name);
      runs.push(input);
      return { runId: RUN_ID };
    },
    audit: (facts: unknown) => audits.push(facts),
  };
  return { events, locks, audits, runs, command: ctx as unknown as CommandContext, query: ctx as unknown as QueryContext };
}

beforeEach(() => setSummaryEnabled(true));
afterEach(() => setSummaryEnabled(false));

describe('meetings.assignee.start', () => {
  it('checks the gate before and under one case-folded lock per (org, member), then starts the run and audits its id only', async () => {
    const h = harness({ orgId: ORG_ID.toUpperCase(), actor: { type: 'user', userId: ` ${USER_ID.toUpperCase()} `, aal: 'aal1' } });
    expect(await assigneeStart.handler(h.command, {})).toEqual({ runId: RUN_ID });
    expect(h.events).toEqual(['gate', 'lock', 'gate', 'kernel.member_vy.run.start']);
    expect(h.locks).toEqual([`${ASSIGNEE_START_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`]);
    expect(assigneeStartLockKey(` ${ORG_ID.toUpperCase()}`, USER_ID.toUpperCase())).toBe(h.locks[0]);
    expect(h.runs).toEqual([expect.objectContaining({ feature: ASSIGNEE_FEATURE, subjectType: ASSIGNEE_FEATURE })]);
    expect(h.audits).toEqual([{ runId: RUN_ID }]);
  });

  it('refuses a connected app, an agent, the system and a blank user before any query', async () => {
    const actors = [
      { type: 'user', userId: USER_ID, aal: 'aal1', mcp: { grantId: RUN_ID, clientId: RUN_ID, kind: 'member', scopes: ['meetings:read'] } },
      { type: 'agent', agentId: RUN_ID, runId: RUN_ID },
      { type: 'system', component: 'worker' },
      { type: 'user', userId: ' \t ', aal: 'aal1' },
    ] as unknown as Array<QueryContext['actor']>;
    for (const actor of actors) {
      const h = harness({ actor });
      await expect(assigneeStart.handler(h.command, {})).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(h.events).toEqual([]);
    }
  });

  it('refuses a blocked caller without taking the lock', async () => {
    const cases: Array<[Partial<State>, string]> = [
      [{ vyUse: false }, 'VY_NOT_ALLOWED'],
      [{ stopped: true }, 'AI_BUDGET_EXHAUSTED'],
      [{ spent: true }, 'AI_BUDGET_EXHAUSTED'],
    ];
    for (const [state, code] of cases) {
      const h = harness({ state });
      await expect(assigneeStart.handler(h.command, {})).rejects.toMatchObject({ code });
      expect(h.events).toEqual(['gate']);
    }
    setSummaryEnabled(false);
    const off = harness();
    await expect(assigneeStart.handler(off.command, {})).rejects.toMatchObject({ code: 'ASSIGNEE_OFF', status: 422 });
    expect(off.events).toEqual([]);
  });

  it('starts no run when Vy is stopped, spent or taken away while waiting for the lock', async () => {
    const changes: Array<[Partial<State>, string]> = [
      [{ vyUse: false }, 'VY_NOT_ALLOWED'],
      [{ stopped: true }, 'AI_BUDGET_EXHAUSTED'],
      [{ spent: true }, 'AI_BUDGET_EXHAUSTED'],
    ];
    for (const [change, code] of changes) {
      const h = harness({ onLock: (state) => Object.assign(state, change) });
      await expect(assigneeStart.handler(h.command, {})).rejects.toMatchObject({ code });
      expect(h.events).toEqual(['gate', 'lock', 'gate']);
      expect(h.audits).toEqual([]);
    }
  });

  it('refuses a reason it does not know', () => {
    expect(() => assertAssigneeVyAllowed(null)).not.toThrow();
    expect(() => assertAssigneeVyAllowed('new_reason' as unknown as AssigneeStatus['reason'])).toThrowError(expect.objectContaining({ code: 'ASSIGNEE_OFF' }));
  });
});

describe('the said name and the people of meetings.assignee.facts', () => {
  it('drops invisible characters, composes the marks and counts characters, not UTF-16 units', () => {
    expect(assigneeSaidName('\u202e anh\u200b \u0000T\u0069\u0301\ufeff ')).toBe('anh Tí');
    expect(assigneeSaidName('\u200b\u2060\u034f\u{e0041}')).toBeNull();
    expect(assigneeSaidName('😀'.repeat(80))).toBe('😀'.repeat(80));
    expect(assigneeSaidName('😀'.repeat(81))).toBeNull();
    expect(assigneeSaidName('a\u200b'.repeat(80))).toBe('a'.repeat(80));
    expect(assigneeSaidName('một hai ba bốn năm sáu bảy tám')).not.toBeNull();
    expect(assigneeSaidName('một hai ba bốn năm sáu bảy tám chín')).toBeNull();
  });

  it('keeps one entry per id whatever its case', () => {
    expect(distinctPeople([{ userId: ` ${LAN_ID.toUpperCase()}`, name: 'Lan' }, { userId: LAN_ID, name: 'Lan 2' }, { userId: ' ', name: 'x' }])).toEqual([{ userId: LAN_ID, name: 'Lan' }]);
  });

  it('lists the recorder once, as an attendee with their seat, though the room and the org spell the id differently', async () => {
    const h = harness({ state: { who: 'anh\u200b T\u0069\u0301' } });
    const facts = await assigneeFacts.handler(h.query, { itemId: ITEM_ID });
    expect(facts).toMatchObject({ eligible: true, said: 'anh Tí' });
    expect(facts.people.map((p) => [p.userId, p.source, p.positions.length])).toEqual([
      [USER_ID, 'attendee', 1],
      [LAN_ID, 'member', 0],
    ]);
  });

  it('asks nothing when code finds the person behind a department tag, or the text is only pronouns', async () => {
    for (const who of ['chị Lan', 'anh chị', '\u200b']) {
      expect(await assigneeFacts.handler(harness({ state: { who } }).query, { itemId: ITEM_ID }), who).toEqual({ eligible: false, said: '', people: [] });
    }
  });
});

describe('assignee match on copied and display names', () => {
  const p = (userId: string, name: string): Person => ({ userId, name });
  const nam = p('nam', '[Sales] Nguyễn Văn Nam');
  const lan = p('lan', '(Kế toán) Lê Lan');

  it('is not split by a character nobody sees', () => {
    for (const said of ['Ng\u200buyễn Văn N\u00adam', 'anh N\u034fam', '\u202eNam\u202c', 'N\u{e0041}am', 'N\u0000am', 'Na\ufe0fm']) {
      expect(matchAssignee(said, [nam], []), JSON.stringify(said)).toMatchObject({ kind: 'one', person: { userId: 'nam' } });
    }
    // A break or a blank a person sees still separates words.
    for (const gap of ['\t', '\n', '\u00a0', '\u2028', '\u3164']) expect(saidNameWords(`anh${gap}Nam`)).toEqual(['nam']);
    expect(visibleName(' Le\u0302\u200b \n Lan ')).toBe('Lê Lan');
  });

  it('finds no name in pronouns alone, or before a description', () => {
    for (const said of ['anh chị', 'Ông Bà', 'anh chi', 'ong ba', 'anh em', 'chị em', 'anh chị em', 'cô chú', 'anh anh/chị', 'anh chị bên kế toán', 'chị bên kho', 'anh của team bán hàng', 'anh bộ phận kho']) {
      expect(matchAssignee(said, [p('chi', 'Nguyễn Linh Chi'), p('ba', 'Lê Ba')], []), said).toEqual({ kind: 'no_name' });
    }
  });

  it('keeps a given name that looks like an honorific, and a name that looks like a connector', () => {
    expect(saidNameWords('chị Chi')).toEqual(['chi']);
    expect(saidNameWords('chị Chi bên kho')).toEqual(['chi']);
    expect(saidNameWords('anh Ba')).toEqual(['ba']);
    expect(saidNameWords('ông Ba')).toEqual(['ba']);
    expect(saidNameWords('anh Anh')).toEqual(['anh']);
    expect(saidNameWords('anh chị Hà')).toEqual(['hà']);
    expect(saidNameWords('anh Ben')).toEqual(['ben']);
    expect(saidNameWords('anh Ben Nguyen')).toEqual(['ben', 'nguyen']);
    expect(saidNameWords('anh Bền bên kho')).toEqual(['bền']);
    expect(saidNameWords('chú Thước bên bảo vệ')).toEqual(['thước']);
    expect(saidNameWords('chị Thược bên kế toán')).toEqual(['thược']);
    expect(saidNameWords('chu Thuoc ben bao ve')).toEqual(['thuoc']);
  });

  it('never cuts a name at a word that only folds to a connector', () => {
    const ben = p('ben', 'Trần Thanh Bền');
    const thanh = p('thanh', 'Lê Thanh');
    expect(matchAssignee('Thanh Bền', [thanh, ben], [])).toMatchObject({ kind: 'one', person: { userId: 'ben' } });
    expect(matchAssignee('Thanh Bền', [thanh], [])).toEqual({ kind: 'none' });
    expect(saidNameWords('anh Nguyễn Văn Bền')).toEqual(['nguyễn', 'văn', 'bền']);
    expect(saidNameWords('Văn Thước bên kho')).toEqual(['văn', 'thước']);
    expect(saidNameWords('Nguyen Van Ben')).toEqual(['nguyen', 'van', 'ben']);
    expect(saidNameWords('chi Lan ben ke toan')).toEqual(['lan']);
    expect(saidNameWords('Lan thuộc bộ phận kho')).toEqual(['lan']);
  });

  it('reads a display name past its department tags', () => {
    expect(matchAssignee('anh Nam', [nam, lan], [])).toMatchObject({ kind: 'one', person: { userId: 'nam' } });
    expect(matchAssignee('Lê Lan', [nam, lan], [])).toMatchObject({ kind: 'one', person: { userId: 'lan' } });
    expect(matchAssignee('Hà', [p('ha', '[HN] (Kho) - Trần Hà (KT)')], [])).toMatchObject({ kind: 'one', person: { userId: 'ha' } });
    // The tag itself names no one, and a tag never closed is not one.
    expect(matchAssignee('Sales', [nam], [])).toEqual({ kind: 'none' });
    expect(matchAssignee('Nam', [p('x', '(Kho Nam')], [])).toEqual({ kind: 'none' });
  });

  it('counts one person listed twice once, in the room, in the org and across both', () => {
    const twice = [p('AB-1', 'Trần Nam'), p(' ab-1 ', 'Trần Nam')];
    expect(matchAssignee('Nam', twice, [])).toEqual({ kind: 'one', person: { userId: 'AB-1', name: 'Trần Nam', source: 'attendee' } });
    expect(matchAssignee('Nam', [], twice)).toMatchObject({ kind: 'one', person: { source: 'member' } });
    expect(matchAssignee('Hải', [p('ab-1', 'Trần Nam')], [p('AB-1', 'Trần Hải')])).toEqual({ kind: 'none' });
    expect(matchAssignee('Nam', [p('ab-1', 'Trần Nam'), p('ab-2', 'Lê Nam')], [])).toEqual({ kind: 'ambiguous' });
  });
});

describe('live container header on crafted bytes', () => {
  const bytes = (...parts: Array<number[] | Uint8Array>) => Uint8Array.from(parts.flatMap((part) => [...part]));
  const fill = (n: number) => Array.from({ length: n }, () => 0);
  const EBML_ID = [0x1a, 0x45, 0xdf, 0xa3];
  const EBML_HEADER = [...EBML_ID, 0x84, ...fill(4)];
  const SEGMENT_ID = [0x18, 0x53, 0x80, 0x67];
  const SEGMENT = [...SEGMENT_ID, 0xff];
  const INFO = [0x15, 0x49, 0xa9, 0x66, 0x82, 0, 0];
  const VOID = [0xec, 0x80];
  const CLUSTER = [0x1f, 0x43, 0xb6, 0x75, 0xff, ...fill(16)];
  const box = (type: string, size: number, real = size) => [size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...[...type].map((c) => c.charCodeAt(0)), ...fill(real - 8)];

  it('refuses a size no number holds exactly and an EBML header longer than the bytes', () => {
    const huge = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe];
    expect(liveContainerHeader(bytes(EBML_ID, huge, fill(32)))).toBeNull();
    expect(liveContainerHeader(bytes(EBML_HEADER, SEGMENT_ID, huge, INFO, CLUSTER))).toBeNull();
    expect(liveContainerHeader(bytes(EBML_ID, [0xfe], fill(32)))).toBeNull();
  });

  it('keeps the children inside a Segment of a known size', () => {
    const inside = bytes(EBML_HEADER, SEGMENT_ID, [0x80 | (INFO.length + CLUSTER.length)], INFO);
    expect([...(liveContainerHeader(bytes(inside, CLUSTER)) ?? [])]).toEqual([...inside]);
    // The Segment may go on after this piece of the stream.
    const longer = bytes(EBML_HEADER, SEGMENT_ID, [0x80 | 100], INFO);
    expect([...(liveContainerHeader(bytes(longer, CLUSTER)) ?? [])]).toEqual([...longer]);
    for (const size of [INFO.length - 1, INFO.length, INFO.length + 3]) expect(liveContainerHeader(bytes(EBML_HEADER, SEGMENT_ID, [0x80 | size], INFO, CLUSTER)), String(size)).toBeNull();
  });

  it('stops at too many elements or boxes and at a header too long', () => {
    const voids = (n: number) => Array.from({ length: n }, () => VOID).flat();
    expect(liveContainerHeader(bytes(EBML_HEADER, SEGMENT, voids(MAX_HEADER_ELEMENTS - 1), CLUSTER))).not.toBeNull();
    expect(liveContainerHeader(bytes(EBML_HEADER, SEGMENT, voids(MAX_HEADER_ELEMENTS), CLUSTER))).toBeNull();
    const frees = (n: number) => Array.from({ length: n }, () => box('free', 8)).flat();
    expect(liveContainerHeader(bytes(box('ftyp', 16), box('moov', 24), frees(MAX_HEADER_ELEMENTS - 3), box('moof', 16)))).not.toBeNull();
    expect(liveContainerHeader(bytes(box('ftyp', 16), box('moov', 24), frees(MAX_HEADER_ELEMENTS - 2), box('moof', 16)))).toBeNull();
    const long = new Uint8Array(1024 * 1024 + 64);
    long.set(box('ftyp', 16), 0);
    long.set(box('moov', 1024 * 1024, 8), 16);
    long.set(box('moof', 16), 16 + 1024 * 1024);
    expect(liveContainerHeader(long)).toBeNull();
  });

  it('refuses a moov cut short and an overflowing ftyp', () => {
    expect(liveContainerHeader(bytes(box('ftyp', 16), box('moov', 200, 40)))).toBeNull();
    expect(liveContainerHeader(bytes(box('ftyp', 0xffffffff, 24)))).toBeNull();
  });

  it('gives a header of its own, which wiping the piece leaves whole', () => {
    const first = Buffer.from(bytes(EBML_HEADER, SEGMENT, INFO, CLUSTER));
    const header = liveContainerHeader(first);
    first.fill(0);
    expect([...(header ?? [])]).toEqual([...EBML_HEADER, ...SEGMENT, ...INFO]);
    const mp4Init = bytes(box('ftyp', 16), box('moov', 24));
    const mp4First = Buffer.from(bytes(mp4Init, box('moof', 16)));
    const mp4HeaderOut = liveContainerHeader(mp4First);
    mp4First.fill(0);
    expect([...(mp4HeaderOut ?? [])]).toEqual([...mp4Init]);
  });

  it('puts a header only before a later piece, and never throws on what is not bytes', () => {
    const piece = Uint8Array.from([9]);
    const header = Uint8Array.from([1]);
    for (const seq of [-1, 1.5, Number.NaN, Infinity]) expect(livePieceFile(seq, piece, header), String(seq)).toBe(piece);
    expect(livePieceFile(2, piece, new Uint8Array(0))).toBe(piece);
    expect(livePieceFile(2, piece, 'x' as unknown as Uint8Array)).toBe(piece);
    expect(livePieceFile(2, null as unknown as Uint8Array, header)).toHaveLength(0);
    for (const bad of [null, undefined, 'x'.repeat(20), fill(20)]) expect(liveContainerHeader(bad as unknown as Uint8Array)).toBeNull();
  });
});
