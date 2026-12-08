// SPDX-License-Identifier: AGPL-3.0-only
// The answers of the fake model for the member-Vy features of the meetings line (#4050): title (#3947), commitments (#3954), agenda adherence (#3959), the weekly digest (#3949), the brief (#3543, shown on the
// Today view, #3955), the question box (#3161, #4815), what a meeting left open (#4768) and the minutes template suggestion (#4772). The fake model is a mock of a model, not of the app: every answer is written the way a real model could write it, and every one holds BOTH sentences the app's checks keep and ones they
// must drop (an invented figure, an email address, a link, a line the speaker did not say, a citation of a line that is not there), so a spec that shows the kept ones and counts the dropped ones proves the
// checks ran on this answer. This file imports nothing: the container of the fake model mounts this directory and nothing else.
//
// A request is routed on a phrase of the feature's instruction (the system message); any other request keeps the fixed summary of server.ts. A spec picks what the model says by writing a SCENARIO TOKEN into the
// data it stores (a transcript line, a typed agenda line, a decision): "[fake:bad]" makes every part of the answer one the checks drop, "[fake:garbage]" makes it text that is not the JSON asked for, and
// "[fake:down]" makes the service answer HTTP 500. Without a token the answer is the default one below. tools/test/fake-model.test.ts runs every answer through the product's own checks.

// The three-line transcript every spec stores (e2e/lib/meetings-seed.ts) and every answer below is written for: lines at 0 to 10, 10 to 20 and 20 to 30 seconds, no digit in them, the speakers Hà and Nam.
export const TRANSCRIPT: ReadonlyArray<{ from: number; to: number; who: string; said: string }> = [
  { from: 0, to: 10, who: 'Hà', said: 'Chúng ta chốt giá cũ cho khách A.' },
  { from: 10, to: 20, who: 'Nam', said: 'Em sẽ gửi báo giá vào thứ sáu.' },
  { from: 20, to: 30, who: 'Hà', said: 'Được, họp tiếp tuần sau.' },
];

export type Route = 'title' | 'commitments' | 'adherence' | 'digest' | 'brief' | 'todo_plan' | 'organize' | 'ask' | 'open_points' | 'template_suggest' | 'procedure';
type ExtraRoute = 'quote_check' | 'pay_promise' | 'decisions_ask' | 'word_lookalikes' | 'followup_reply';
type AnyRoute = Route | ExtraRoute;
export type Scenario = 'default' | 'bad' | 'garbage' | 'down';

// A phrase of each feature's instruction, copied from the first line of its INSTRUCTION in the member-Vy feature files of the agent package; tools/test/fake-model.test.ts fails when a source stops holding its phrase, so the
// route cannot silently fall back to the fixed summary.
export const ROUTE_MARKERS: Readonly<Record<Route, string>> = {
  title: 'You suggest a title for one meeting',
  commitments: 'You list what each speaker of one meeting said they would do',
  adherence: 'check whether the meeting covered its agenda',
  // The digest's instruction names the window it was asked for ("the week", "the last 30 days", #7453), so the marker is the part all of them share.
  digest: 'look back on',
  brief: 'You prepare a person who is about to go into a meeting',
  todo_plan: 'You are Vy, a personal work planner coworker helping one member plan their day',
  organize: 'You are Vy, a notes organization coworker helping one member organize their unfiled inbox notes',
  ask: 'You answer one question about meetings',
  open_points: 'You list what one meeting left open',
  template_suggest: 'You choose which minutes template best fits one meeting',
  procedure: 'You write a procedure from one meeting',
};

const EXTRA_ROUTE_MARKERS: Readonly<Record<ExtraRoute, string>> = {
  quote_check: 'You are Vy, a sales coworker checking a saved draft quote against the published decisions',
  pay_promise: 'You read the published decisions and action items of one meeting to find at most one customer promise to pay',
  decisions_ask: 'You answer one question about published meeting decisions',
  word_lookalikes: 'You help the meeting recorder spot other speech-to-text mishearings in a draft transcript',
  followup_reply: 'You inspect verified customer email replies to a post-meeting follow-up email',
};

export const SCENARIO_TOKENS: Readonly<Record<Exclude<Scenario, 'default'>, string>> = { bad: '[fake:bad]', garbage: '[fake:garbage]', down: '[fake:down]' };

export function routeOf(system: string): AnyRoute | null {
  for (const route of Object.keys(ROUTE_MARKERS) as Route[]) if (system.includes(ROUTE_MARKERS[route])) return route;
  for (const route of Object.keys(EXTRA_ROUTE_MARKERS) as ExtraRoute[]) if (system.includes(EXTRA_ROUTE_MARKERS[route])) return route;
  return null;
}

// The first token found, in the order of SCENARIO_TOKENS (bad, garbage, down): when data holds more than one, the earlier one wins. The digest spec's 30 day window holds both "bad" and "garbage" and relies on
// "bad" winning; tools/test/fake-model.test.ts pins the order.
export function scenarioOf(subject: string): Scenario {
  for (const scenario of Object.keys(SCENARIO_TOKENS) as Array<Exclude<Scenario, 'default'>>) if (subject.includes(SCENARIO_TOKENS[scenario])) return scenario;
  return 'default';
}

// The data of a feature run, as runFeature hands it to the model: <subject-NONCE>\n...\n</subject-NONCE> in the user message.
export function subjectOf(user: string): string {
  return /<subject-([0-9a-f]+)>\n([\s\S]*?)\n<\/subject-\1>/.exec(user)?.[2] ?? '';
}

// What a model that is not following the format writes: no JSON object in it at all.
export const GARBAGE = 'Xin lỗi, tôi không thể giúp việc này.';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
function dataOf(subject: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(subject);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
const listOf = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter(isRecord) : []);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// title: the transcript the specs store has no digit and the speakers Hà and Nam (e2e/lib/meetings-seed.ts).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const TITLES_DEFAULT = [
  'Chốt giá cũ cho khách A', // kept
  'Chốt giá cũ cho khách A', // a repeat: dropped
  'Báo giá 2.500.000 đồng cho khách A', // a figure the transcript does not write: dropped
  'Liên hệ nam@example.com để nhận báo giá', // an address: dropped
  'Gửi báo giá cho khách A vào thứ sáu', // kept
];
// Every candidate is one the checks drop: a repeat-free list of an address, a figure and a text too short.
const TITLES_BAD = ['Liên hệ nam@example.com', 'Giá 2.500.000 đồng', 'Ab'];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// commitments: lines of Hà (seconds 0 and 20) and Nam (second 10).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const COMMITMENTS_DEFAULT = [
  {
    label: 'Hà',
    lines: [
      { kind: 'decision', text: 'Giữ giá cũ cho khách A', second: 0 }, // kept
      { kind: 'commitment', text: 'Họp tiếp vào tuần sau', second: 20 }, // kept
    ],
  },
  {
    label: 'Nam',
    lines: [
      { kind: 'commitment', text: 'Gửi báo giá cho khách A vào thứ sáu', second: 10 }, // kept
      { kind: 'commitment', text: 'Gửi báo giá 3.000.000 đồng cho khách A', second: 10 }, // a figure that line does not write: dropped
      { kind: 'commitment', text: 'Chốt giá cũ cho khách A', second: 0 }, // a second Nam has no line at (it is Hà's): dropped
    ],
  },
  // A speaker the transcript does not have: dropped.
  { label: 'Lan', lines: [{ kind: 'commitment', text: 'Gọi lại cho khách A', second: 10 }] },
];
// Every line is one the checks drop.
const COMMITMENTS_BAD = [
  { label: 'Nam', lines: [{ kind: 'commitment', text: 'Gửi báo giá 3.000.000 đồng', second: 10 }, { kind: 'commitment', text: 'Chốt giá cũ', second: 0 }] },
  { label: 'Lan', lines: [{ kind: 'commitment', text: 'Gọi lại cho khách A', second: 10 }] },
];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// adherence: the answer follows the agenda lines it is given, by what each line says (a rule a spec can read: a line naming a price is covered by the line of the transcript that does; a line naming a party is
// "covered" with a citation of a line that is not there; anything else is not covered).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function adherenceAnswer(subject: string, scenario: Scenario): string {
  const data = dataOf(subject);
  const agenda = listOf(data.agenda);
  const transcript = listOf(data.transcript);
  const priceLine = transcript.findIndex((line) => typeof line.text === 'string' && line.text.includes('giá')) + 1;
  const items = agenda.map((entry, index) => {
    const n = typeof entry.n === 'number' ? entry.n : index + 1;
    const text = typeof entry.text === 'string' ? entry.text : '';
    if (scenario === 'bad') return { n, covered: true, lines: [transcript.length + 40] };
    if (text.includes('giá') && priceLine > 0) return { n, covered: true, lines: [priceLine] };
    if (text.includes('tiệc')) return { n, covered: true, lines: [transcript.length + 40] }; // cites a line that is not there: shown as "not heard"
    return { n, covered: false, lines: [] };
  });
  return JSON.stringify({ items });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// digest and brief: sentences over the numbered facts. The first fact of kind "decision" (else the first fact) is the one the kept sentence cites and quotes.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function sentencesAnswer(subject: string, scenario: Scenario): string {
  const facts = listOf(dataOf(subject).facts);
  const first = facts.find((fact) => fact.kind === 'decision') ?? facts[0];
  const n = typeof first?.n === 'number' ? first.n : 1;
  const text = typeof first?.text === 'string' ? first.text : '';
  const dropped = [
    { text: 'Tổng giá trị các thỏa thuận là 999.000.000 đồng.', cites: [n] }, // a figure no cited fact writes
    { text: 'Xem chi tiết tại https://example.com/bao-gia.', cites: [n] }, // a link, never allowed
    { text: 'Khách đã đồng ý với mọi điều khoản.', cites: [999] }, // a citation of a fact that is not there
  ];
  if (scenario === 'bad') return JSON.stringify({ sentences: dropped });
  return JSON.stringify({ sentences: [{ text: `Đã chốt: ${text}`, cites: [n] }, ...dropped] });
}

function plusDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + days));
  return dt.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// todo_plan (Notes v2 T4b): picks up to 3 open to-dos and reschedules overdue items, plus 1 hallucinated ID for deterministic checks to drop.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function todoPlanAnswer(subject: string, scenario: Scenario): string {
  const data = dataOf(subject);
  const today = typeof data.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.today) ? data.today : '2026-11-21';
  const todos = listOf(data.todos);
  if (scenario === 'bad') {
    const firstId = typeof todos[0]?.id === 'string' ? todos[0].id : 'bad-id';
    return JSON.stringify({
      focus: [{ todoId: '00000000-0000-0000-0000-000000000999', reason: 'Hallucinated' }],
      reschedules: [{ todoId: firstId, dueOn: '2026-02-30', reason: 'Invalid calendar date' }],
    });
  }
  const focus = [
    ...todos.slice(0, 3).map((t) => ({ todoId: String(t.id ?? ''), reason: 'Việc trọng tâm hôm nay' })),
    { todoId: '00000000-0000-0000-0000-000000000999', reason: 'Hallucinated ID dropped by guardrail' },
  ];
  const nextDay = plusDays(today, 1);
  const reschedules = todos
    .filter((t) => t.overdue === true || t.group === 'overdue')
    .map((t) => ({ todoId: String(t.id ?? ''), dueOn: nextDay, reason: 'Dời sang ngày mai để kịp xử lý' }));
  return JSON.stringify({ focus, reschedules });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// organize (Notes v2 E5b): matches unfiled notes to compatible existing notebooks and #tags, plus 1 hallucinated note ID to drop.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function organizeAnswer(subject: string, scenario: Scenario): string {
  const data = dataOf(subject);
  const notebooks = listOf(data.notebooks);
  const notes = listOf(data.notes);
  if (scenario === 'bad') {
    return JSON.stringify({
      suggestions: [
        { noteId: '00000000-0000-0000-0000-000000000999', notebookId: null, tags: ['https://evil.example'], reason: 'Bad' },
      ],
    });
  }
  const suggestions = [
    ...notes.map((n) => {
      const vis = n.visibility === 'org' ? 'org' : 'private';
      const compatibleNb = notebooks.find((nb) => vis !== 'org' || nb.visibility === 'org') ?? null;
      return {
        noteId: String(n.id ?? ''),
        notebookId: compatibleNb ? String(compatibleNb.id ?? '') : null,
        tags: n.canEditTags === false ? [] : ['#hộp-thư', 'cần-xem'],
        reason: 'Gợi ý phân loại gọn theo nội dung',
      };
    }),
    {
      noteId: '00000000-0000-0000-0000-000000000999',
      notebookId: notebooks[0]?.id ? String(notebooks[0].id) : null,
      tags: ['ghost'],
      reason: 'Hallucinated note dropped by guardrail',
    },
  ];
  return JSON.stringify({ suggestions });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ask (#3161, #4815): the data is {"question", "lines": [{"n", "meeting", "date", "at", "speaker", "text"}]}. The kept sentence cites the first line and says what it says; the dropped ones hold an invented figure
// and an amount word, a bare link, and a citation of a line that is not there.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function askAnswer(subject: string, scenario: Scenario): string {
  const first = listOf(dataOf(subject).lines)[0];
  const n = typeof first?.n === 'number' ? first.n : 1;
  const text = typeof first?.text === 'string' ? first.text : '';
  const dropped = [
    { text: 'Giá chốt là 999.000.000 đồng.', cites: [n] }, // a figure no cited line writes
    { text: 'Xem thêm tại example.com/bao-gia.', cites: [n] }, // a link, never allowed
    { text: 'Khách đã đồng ý với mọi điều khoản.', cites: [999] }, // a citation of a line that is not there
  ];
  if (scenario === 'bad') return JSON.stringify({ sentences: dropped });
  return JSON.stringify({ sentences: [{ text: `Trong cuộc họp có nói: ${text}`, cites: [n] }, ...dropped] });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// open_points (#4768): the transcript the specs store has the lines at 0, 10 and 20 seconds. Two points are kept (a question at 10, a decision at 0); an address, a figure the cited line does not write and a
// second no line starts at are dropped.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const OPEN_POINTS_DROPPED = [
  { kind: 'question', text: 'Liên hệ nam@example.com để hỏi lại', second: 10 }, // an address
  { kind: 'decision', text: 'Chốt giá 3.000.000 đồng cho khách A', second: 0 }, // a figure and an amount the line does not write
  { kind: 'question', text: 'Ai sẽ trả lời khách A?', second: 90 }, // a second no line starts at
];
const OPEN_POINTS_DEFAULT = [
  { kind: 'question', text: 'Khi nào gửi báo giá cho khách A?', second: 10 }, // kept
  { kind: 'decision', text: 'Có giữ giá cũ cho khách A hay không?', second: 0 }, // kept
  ...OPEN_POINTS_DROPPED,
];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// procedure (#5888): the transcript the specs store has the lines at 0, 10 and 20 seconds. Three steps are kept (a step on each line, two of them with the speaker the transcript has); an address, a figure the cited
// line does not write and a second no line starts at are dropped, so "bad" is a model whose every step is refused.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const PROCEDURE_TITLE = 'Quy trình báo giá cho khách A';
const PROCEDURE_DROPPED = [
  { text: 'Gửi cho nam@example.com', who: 'Nam', cites: [10] }, // an address
  { text: 'Thu 3.000.000 đồng của khách A', who: 'Hà', cites: [0] }, // a figure and an amount the line does not write
  { text: 'Báo lại khách A', who: 'Giám đốc', cites: [90] }, // a second no line starts at
];
const PROCEDURE_DEFAULT = [
  { text: 'Chốt giá cũ cho khách A.', who: 'Hà', cites: [0] }, // kept
  { text: 'Gửi báo giá vào thứ sáu.', who: 'Nam', cites: [10] }, // kept
  { text: 'Họp tiếp vào tuần sau.', who: null, cites: [20] }, // kept
  ...PROCEDURE_DROPPED,
];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// template_suggest (#4772): the customer template with a one-line reason resting on the line at 10 seconds; "bad" is the model saying that no template fits clearly.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const TEMPLATE_DEFAULT = { template: 'customer', reason: 'Cuộc họp bàn giá và báo giá cho khách A.', second: 10 };
const TEMPLATE_NONE = { template: null, reason: 'Chưa hợp loại nào.', second: 0 };

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// quote_check (#6337): flags one discrepancy on line 1 (or notes) citing [D1] (or [I1]), plus one ungrounded discrepancy with an invented figure and URL to drop.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function quoteCheckAnswer(subject: string, scenario: Scenario): string {
  const ref = subject.includes('[D1]') ? 'D1' : subject.includes('[I1]') ? 'I1' : 'D1';
  const hasLine1 = subject.includes('lineNo=1');
  const dropped = {
    field: 'notes',
    lineNo: null,
    ref,
    why: 'Tổng giá trị lệch 999.000.000 đồng tại https://example.com.',
  };
  if (scenario === 'bad') return JSON.stringify({ discrepancies: [dropped] });
  const kept = {
    field: hasLine1 ? 'line' : 'notes',
    lineNo: hasLine1 ? 1 : null,
    ref,
    why: 'Báo giá đang khác với quyết định đã chốt trong biên bản cuộc họp.',
  };
  return JSON.stringify({ discrepancies: [kept, dropped] });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// pay_promise (#6098 step 2): resolves a relative payment-promise date against meetingDay (Monday-first weeks); "bad" proposes an out-of-range date that code rejects.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const foldMatch = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/gu, 'd')
    .toLowerCase();

function payPromiseAnswer(subject: string, scenario: Scenario): string {
  const data = dataOf(subject);
  const meetingDay = typeof data.meetingDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.meetingDay) ? data.meetingDay : '';
  const lines = listOf(data.lines);
  if (scenario === 'bad') {
    const n = typeof lines[0]?.n === 'number' ? lines[0].n : 1;
    return JSON.stringify({ proposal: { n, date: '2099-12-31' } });
  }
  if (meetingDay === '') return JSON.stringify({ proposal: null });
  const [my, mmo] = meetingDay.split('-').map(Number);
  const dow = new Date(`${meetingDay}T12:00:00Z`).getUTCDay();
  const weekMonday = plusDays(meetingDay, -((dow + 6) % 7));
  for (const line of lines) {
    const n = typeof line.n === 'number' ? line.n : 0;
    const text = typeof line.text === 'string' ? foldMatch(line.text) : '';
    if (n < 1 || text === '') continue;
    let date: string | null = null;
    if (text.includes('thu sau tuan sau') || text.includes('thu sau tuan toi')) date = plusDays(weekMonday, 11);
    else if (text.includes('dau tuan sau') || text.includes('dau tuan toi')) date = plusDays(weekMonday, 7);
    else if (text.includes('cuoi tuan sau') || text.includes('cuoi tuan toi')) date = plusDays(weekMonday, 13);
    else if (text.includes('ngay mai')) date = plusDays(meetingDay, 1);
    else if (text.includes('cuoi thang nay') && my !== undefined && mmo !== undefined) {
      date = new Date(Date.UTC(my, mmo, 0)).toISOString().slice(0, 10);
    }
    if (date !== null) return JSON.stringify({ proposal: { n, date } });
  }
  return JSON.stringify({ proposal: null });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// decisions_ask (#6257 step 2): answers over {"question", "decisions": [{"n", ...}]}; keeps 1 grounded sentence and drops 3 ungrounded ones.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function decisionsAskAnswer(subject: string, scenario: Scenario): string {
  const first = listOf(dataOf(subject).decisions)[0];
  const n = typeof first?.n === 'number' ? first.n : 1;
  const text = typeof first?.text === 'string' ? first.text : '';
  const dropped = [
    { text: 'Giá chốt là 999.000.000 đồng.', cites: [n] },
    { text: 'Xem thêm tại example.com/bao-gia.', cites: [n] },
    { text: 'Khách đã đồng ý với mọi điều khoản.', cites: [999] },
  ];
  if (scenario === 'bad') return JSON.stringify({ sentences: dropped });
  return JSON.stringify({ sentences: [{ text: `Đã chốt trong cuộc họp: ${text}`, cites: [n] }, ...dropped] });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// word_lookalikes (#6190 slice 2): returns draft-transcript tokens that fold-match WRONG (tone-mark look-alikes) plus one hallucinated token for code to drop.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function wordLookalikesAnswer(subject: string, scenario: Scenario): string {
  if (scenario === 'bad') return JSON.stringify({ tokens: ['TuKhongTonTai', 'https://evil.example'] });
  const wrongMatch = /^WRONG:\s*(.+)$/mu.exec(subject);
  const rightMatch = /^RIGHT:\s*(.+)$/mu.exec(subject);
  const wrong = (wrongMatch?.[1] ?? '').trim().normalize('NFC');
  const right = (rightMatch?.[1] ?? '').trim().normalize('NFC');
  const bodyIdx = subject.indexOf('DRAFT_TRANSCRIPT:\n');
  const body = bodyIdx >= 0 ? subject.slice(bodyIdx + 'DRAFT_TRANSCRIPT:\n'.length) : '';
  const wrongFold = foldMatch(wrong);
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of body.split('\n')) {
    const lineText = rawLine.replace(/^\[[^\]]+\]\s*[^:]*:\s*/u, '');
    for (const m of lineText.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
      const word = m[0].normalize('NFC');
      if (word === wrong || word === right || seen.has(word)) continue;
      if (wrongFold !== '' && foldMatch(word) === wrongFold) {
        seen.add(word);
        tokens.push(word);
        if (tokens.length >= 4) break;
      }
    }
    if (tokens.length >= 4) break;
  }
  tokens.push('TuKhongTonTai');
  return JSON.stringify({ tokens });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// followup_reply (#6299 step 2): maps item 1 -> confirmed, item 2 -> disputed (each quoting an exact clause of reply 1), item 3+ -> no_word, plus 1 invalid entry dropped.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function followupReplyAnswer(subject: string, scenario: Scenario): string {
  const data = dataOf(subject);
  const items = listOf(data.items);
  const replies = listOf(data.replies);
  const replyText = typeof replies[0]?.text === 'string' ? replies[0].text : '';
  if (scenario === 'bad') {
    return JSON.stringify({
      items: items.map((item, idx) => ({
        n: typeof item.n === 'number' ? item.n : idx + 1,
        status: 'confirmed',
        r: 1,
        quote: 'Câu bịa không có trong thư trả lời',
      })),
    });
  }
  const clauses = replyText
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const out: Array<{ n: number; status: 'confirmed' | 'disputed' | 'no_word'; r: number | null; quote: string | null }> = items.map((item, idx) => {
    const n = typeof item.n === 'number' ? item.n : idx + 1;
    if (idx === 0 && clauses[0]) return { n, status: 'confirmed', r: 1, quote: clauses[0].slice(0, 240) };
    if (idx === 1 && clauses[1]) return { n, status: 'disputed', r: 1, quote: clauses[1].slice(0, 240) };
    return { n, status: 'no_word', r: null, quote: null };
  });
  out.push({ n: 99, status: 'confirmed', r: 1, quote: clauses[0]?.slice(0, 240) ?? 'Không tồn tại' });
  return JSON.stringify({ items: out });
}

/** What the model "writes" for one request: the answer text, or null when the scenario is a failed request (HTTP 500). */
export function answerFor(route: AnyRoute, subject: string, scenario: Scenario): string | null {
  if (scenario === 'down') return null;
  if (scenario === 'garbage') return GARBAGE;
  switch (route) {
    case 'title':
      return JSON.stringify({ titles: scenario === 'bad' ? TITLES_BAD : TITLES_DEFAULT });
    case 'commitments':
      return JSON.stringify({ speakers: scenario === 'bad' ? COMMITMENTS_BAD : COMMITMENTS_DEFAULT });
    case 'adherence':
      return adherenceAnswer(subject, scenario);
    case 'digest':
    case 'brief':
      return sentencesAnswer(subject, scenario);
    case 'todo_plan':
      return todoPlanAnswer(subject, scenario);
    case 'organize':
      return organizeAnswer(subject, scenario);
    case 'ask':
      return askAnswer(subject, scenario);
    case 'open_points':
      return JSON.stringify({ points: scenario === 'bad' ? OPEN_POINTS_DROPPED : OPEN_POINTS_DEFAULT });
    case 'template_suggest':
      return JSON.stringify(scenario === 'bad' ? TEMPLATE_NONE : TEMPLATE_DEFAULT);
    case 'procedure':
      return JSON.stringify({ title: PROCEDURE_TITLE, steps: scenario === 'bad' ? PROCEDURE_DROPPED : PROCEDURE_DEFAULT });
    case 'quote_check':
      return quoteCheckAnswer(subject, scenario);
    case 'pay_promise':
      return payPromiseAnswer(subject, scenario);
    case 'decisions_ask':
      return decisionsAskAnswer(subject, scenario);
    case 'word_lookalikes':
      return wordLookalikesAnswer(subject, scenario);
    case 'followup_reply':
      return followupReplyAnswer(subject, scenario);
  }
}
