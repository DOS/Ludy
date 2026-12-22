// SPDX-License-Identifier: AGPL-3.0-only
// Pure parser, bounds, formula-injection neutralization, and command contract tests for Wave 36D Slice 1 (#11625).
import { describe, expect, it } from 'vitest';
import {
  PROJECT_IMPORT_MAX_CHECKLIST_STEPS,
  PROJECT_IMPORT_MAX_COLUMNS,
  PROJECT_IMPORT_MAX_FILE_BYTES,
  PROJECT_IMPORT_MAX_LABELS,
  PROJECT_IMPORT_MAX_PASTE_BYTES,
  PROJECT_IMPORT_MAX_TASK_LABELS,
  PROJECT_IMPORT_MAX_TASKS,
  PROJECT_IMPORT_TITLE_MAX,
  buildProjectImportRejectsCsv,
  buildProjectTasksFromTable,
  deduplicateHeaders,
  guessProjectColumnMapping,
  inferImportTaskStatus,
  neutralizeFormulaCell,
  normalizeImportDueDate,
  normalizeImportPriority,
  parseImportChecklistCell,
  parseImportLabelsCell,
  parseProjectImportText,
  projectImportTitleKey,
  zProjectImportInput,
} from '@ludy/kernel-contract';
import { projectImport, projectImportSeats } from '../src/index.ts';

const VALID_ID = '11111111-1111-4111-8111-111111111111';

describe('Wave 36D Slice 1: Project Migration Importer pure parsers & bounds (#11625)', () => {
  it('parses Trello Board JSON: skips archived lists/cards, maps lists -> columns/statuses, labels, checklists, due dates, members', () => {
    const trelloBoard = {
      name: 'Launch Q3',
      desc: 'Main launch board',
      lists: [
        { id: 'l1', name: 'Backlog', closed: false, pos: 1 },
        { id: 'l2', name: 'Doing', closed: false, pos: 2 },
        { id: 'l3', name: 'Review', closed: false, pos: 3 },
        { id: 'l4', name: 'Done', closed: false, pos: 4 },
        { id: 'l5', name: 'Old Archived List', closed: true, pos: 5 },
      ],
      labels: [
        { id: 'lb1', name: 'Backend', color: 'blue' },
        { id: 'lb2', name: 'Urgent', color: 'red' },
      ],
      members: [
        { id: 'm1', fullName: 'Nguyen Minh', username: 'minh', email: 'minh@example.com' },
      ],
      checklists: [
        {
          id: 'cl1',
          idCard: 'c1',
          name: 'QA Steps',
          checkItems: [
            { name: 'Run smoke checks', state: 'complete', pos: 1 },
            { name: 'Sign off release', state: 'incomplete', pos: 2 },
          ],
        },
      ],
      cards: [
        {
          id: 'c1',
          idList: 'l2',
          name: 'Build checkout page',
          desc: 'Includes VietQR flow',
          closed: false,
          due: '2026-08-20T17:00:00.000Z',
          pos: 1,
          idLabels: ['lb1', 'lb2'],
          idMembers: ['m1'],
        },
        {
          id: 'c2',
          idList: 'l4',
          name: 'Setup domain',
          desc: '',
          closed: false,
          due: null,
          pos: 2,
          labels: [{ id: 'lb3', name: 'Ops', color: 'green' }],
        },
        {
          id: 'c3',
          idList: 'l1',
          name: 'Archived card',
          closed: true,
          pos: 3,
        },
        {
          id: 'c4',
          idList: 'l5',
          name: 'Card in archived list',
          closed: false,
          pos: 4,
        },
      ],
    };

    const res = parseProjectImportText(JSON.stringify(trelloBoard), { filename: 'trello-export.json' });
    expect(res.ok).toBe(true);
    if (!res.ok || res.kind !== 'structured') throw new Error('expected structured Trello result');

    expect(res.format).toBe('trello_json');
    expect(res.suggestedProjectName).toBe('Launch Q3');
    expect(res.suggestedDescription).toBe('Main launch board');
    expect(res.columns.map((c) => [c.name, c.taskStatus])).toEqual([
      ['Backlog', 'todo'],
      ['Doing', 'in_progress'],
      ['Review', 'in_review'],
      ['Done', 'done'],
    ]);
    expect(res.tasks).toHaveLength(2);
    expect(res.rejectedRows.map((r) => r.reasonCode)).toEqual(['ARCHIVED_CARD', 'ARCHIVED_CARD']);

    const first = res.tasks[0]!;
    expect(first.title).toBe('Build checkout page');
    expect(first.status).toBe('in_progress');
    expect(first.columnName).toBe('Doing');
    // 2026-08-20T17:00:00.000Z converts to 2026-08-21 00:00 in Asia/Ho_Chi_Minh (+07:00)
    expect(first.dueOn).toBe('2026-08-21');
    expect(first.labels).toEqual(['Backend', 'Urgent']);
    expect(first.assigneeHint).toBe('minh@example.com');
    expect(first.checklist).toEqual([
      { text: 'Run smoke checks', done: true },
      { text: 'Sign off release', done: false },
    ]);

    const second = res.tasks[1]!;
    expect(second.status).toBe('done');
    expect(second.labels).toEqual(['Ops']);
  });

  it('parses Asana JSON (sections, priority custom field, subtasks -> checklist, tags, completed)', () => {
    const asanaExport = {
      data: [
        {
          gid: '101',
          name: 'Prepare Q4 tax report',
          notes: 'Collect VAT receipts',
          completed: false,
          due_on: '2026-10-15',
          assignee: { name: 'Tran Lan', email: 'lan@example.com' },
          memberships: [{ project: { name: 'Finance Ops' }, section: { name: 'In Review' } }],
          tags: [{ name: 'VAT', color: 'orange' }],
          custom_fields: [{ name: 'Priority', display_value: 'High' }],
          subtasks: [
            { name: 'Export ledger', completed: true },
            { name: 'Check invoices', completed: false },
          ],
        },
        {
          gid: '102',
          name: 'Archive Q3 folder',
          completed: true,
          memberships: [{ project: { name: 'Finance Ops' }, section: { name: 'To do' } }],
        },
      ],
    };

    const res = parseProjectImportText(JSON.stringify(asanaExport), { filename: 'asana.json' });
    expect(res.ok).toBe(true);
    if (!res.ok || res.kind !== 'structured') throw new Error('expected structured Asana result');

    expect(res.format).toBe('asana_json');
    expect(res.suggestedProjectName).toBe('Finance Ops');
    expect(res.tasks).toHaveLength(2);
    expect(res.tasks[0]!.status).toBe('in_review');
    expect(res.tasks[0]!.priority).toBe('high');
    expect(res.tasks[0]!.dueOn).toBe('2026-10-15');
    expect(res.tasks[0]!.assigneeHint).toBe('lan@example.com');
    expect(res.tasks[0]!.checklist).toEqual([
      { text: 'Export ledger', done: true },
      { text: 'Check invoices', done: false },
    ]);
    expect(res.tasks[1]!.status).toBe('done');
  });

  it('auto-detects Asana CSV, prefers Assignee Email, and honors Completed At as done', () => {
    const csv = [
      'Task ID,Created At,Completed At,Name,Section/Column,Assignee,Assignee Email,Due Date,Tags,Notes',
      '1,2026-05-01,,Design hero banner,In progress,Minh,minh@example.com,2026-05-20,"Design,Web",Use brand colors',
      '2,2026-05-01,2026-05-05,Register domain,To do,Lan,lan@example.com,2026-05-10,Ops,Done early',
    ].join('\n');

    const res = parseProjectImportText(csv, { filename: 'asana-export.csv' });
    expect(res.ok).toBe(true);
    if (!res.ok || res.kind !== 'tabular') throw new Error('expected tabular Asana CSV result');

    expect(res.format).toBe('asana_csv');
    expect(res.columnMapping['Name']).toBe('title');
    expect(res.columnMapping['Section/Column']).toBe('column');
    expect(res.columnMapping['Assignee Email']).toBe('assignee');
    expect(res.columnMapping['Completed At']).toBe('');

    const built = buildProjectTasksFromTable({
      headers: res.headers,
      rows: res.rows,
      columnMapping: res.columnMapping,
      statusMapping: { 'In progress': 'in_progress', 'To do': 'todo' },
      skipDuplicates: true,
      todayIso: '2026-05-15',
    });
    expect(built.tasks).toHaveLength(2);
    expect(built.tasks[0]!.assigneeHint).toBe('minh@example.com');
    expect(built.tasks[0]!.status).toBe('in_progress');
    expect(built.tasks[0]!.labels).toEqual(['Design', 'Web']);
    expect(built.tasks[1]!.status).toBe('done');
  });

  it('parses Vietnamese CSV/TSV/paste headers and normalizes statuses, priorities, dates, labels, and checklists', () => {
    const tsv = [
      'Tên việc\tMô tả\tTrạng thái\tHạn hoàn thành\tƯu tiên\tNhãn\tNgười phụ trách\tChecklist',
      'Thiết kế landing\tBản mobile\tĐang làm\t25/06/2026\tKhẩn cấp\tUI;Web\tlan@example.com\t[x] Wireframe; [ ] Prototype',
      'Nghiệm thu\tChốt khách\tChờ duyệt\t46123\tCao\tClient\t\t- Kiểm tra copy',
    ].join('\n');

    const res = parseProjectImportText(tsv, { sourceHint: 'paste' });
    expect(res.ok).toBe(true);
    if (!res.ok || res.kind !== 'tabular') throw new Error('expected tabular paste result');

    expect(res.format).toBe('paste');
    expect(res.columnMapping['Tên việc']).toBe('title');
    expect(res.columnMapping['Hạn hoàn thành']).toBe('dueOn');
    expect(res.columnMapping['Ưu tiên']).toBe('priority');

    const built = buildProjectTasksFromTable({
      headers: res.headers,
      rows: res.rows,
      columnMapping: res.columnMapping,
      statusMapping: {},
      skipDuplicates: true,
      todayIso: '2026-06-01',
    });
    expect(built.tasks).toHaveLength(2);
    expect(built.tasks[0]!.status).toBe('in_progress');
    expect(built.tasks[0]!.dueOn).toBe('2026-06-25');
    expect(built.tasks[0]!.priority).toBe('urgent');
    expect(built.tasks[0]!.checklist).toEqual([
      { text: 'Wireframe', done: true },
      { text: 'Prototype', done: false },
    ]);
    expect(built.tasks[1]!.status).toBe('in_review');
    expect(built.tasks[1]!.dueOn).toBe('2026-04-11');
    expect(built.tasks[1]!.priority).toBe('high');
    expect(built.overdueCount).toBe(1);

    expect(inferImportTaskStatus('Đã hoàn thành')).toBe('done');
    expect(inferImportTaskStatus('Hoàn tất')).toBe('done');
    expect(inferImportTaskStatus('Đã đóng')).toBe('done');
    expect(inferImportTaskStatus('Đã duyệt')).toBe('done');
    expect(inferImportTaskStatus('Đã nghiệm thu')).toBe('done');
    expect(inferImportTaskStatus('Đã review xong')).toBe('done');
    expect(inferImportTaskStatus('Chưa hoàn thành')).toBe('todo');
    expect(inferImportTaskStatus('Chưa xong')).toBe('todo');
    expect(inferImportTaskStatus('Cần hoàn thành')).toBe('todo');
    expect(inferImportTaskStatus('To be completed')).toBe('todo');
    expect(inferImportTaskStatus('Sắp hoàn thành')).toBe('in_progress');
    expect(inferImportTaskStatus('Partially completed')).toBe('in_progress');
    expect(inferImportTaskStatus('Not done')).toBe('todo');
    expect(inferImportTaskStatus('Not completed')).toBe('todo');
    expect(inferImportTaskStatus('Undone')).toBe('todo');
    expect(inferImportTaskStatus('Incomplete')).toBe('todo');
    expect(inferImportTaskStatus('In progress')).toBe('in_progress');
    expect(inferImportTaskStatus('In review')).toBe('in_review');
    // When Section and Status disagree (e.g. Section=Marketing, Status=Đang làm), preserve section as a task label
    const mismatchedSection = buildProjectTasksFromTable({
      headers: ['Tên việc', 'Cột', 'Trạng thái'],
      rows: [['Chạy chiến dịch Q3', 'Marketing', 'Đang làm']],
      columnMapping: { 'Tên việc': 'title', Cột: 'column', 'Trạng thái': 'status' },
      statusMapping: {},
      skipDuplicates: true,
      todayIso: '2026-06-01',
    });
    expect(mismatchedSection.tasks).toHaveLength(1);
    expect(mismatchedSection.tasks[0]!.status).toBe('in_progress');
    expect(mismatchedSection.tasks[0]!.columnName).toBeNull();
    expect(mismatchedSection.tasks[0]!.labels).toEqual(['Marketing']);
    expect(mismatchedSection.labels.map((l) => l.name)).toContain('Marketing');
    expect(normalizeImportPriority('P0')).toBe('urgent');
    expect(normalizeImportDueDate('15 May 2026')).toBe('2026-05-15');
    expect(normalizeImportDueDate('2026/06/15')).toBe('2026-06-15');
    expect(normalizeImportDueDate('15/06/2026 17:00')).toBe('2026-06-15');
    expect(normalizeImportDueDate('2026-02-31')).toBeNull();
    // Title dedupe key preserves Vietnamese diacritics, symbols, and non-Latin scripts while normalizing NFC/case/spaces
    expect(projectImportTitleKey('Đặt bàn')).not.toBe(projectImportTitleKey('Đặt bán'));
    expect(projectImportTitleKey('Learn C++')).not.toBe(projectImportTitleKey('Learn C#'));
    expect(projectImportTitleKey('Задача 1')).not.toBe(projectImportTitleKey('Отчет 1'));
    expect(projectImportTitleKey('Đặt bàn'.normalize('NFD'))).toBe(projectImportTitleKey('  đặt   bàn  '));
    // deduplicateHeaders never produces colliding header keys
    expect(deduplicateHeaders(['A', 'A', 'A (2)'])).toEqual(['A', 'A (2)', 'A (2) (2)']);
    expect(deduplicateHeaders(['A (2)', 'A', 'A'])).toEqual(['A (2)', 'A', 'A (3)']);
    // Single-column paste with commas in task titles keeps full titles intact
    const singleColPaste = parseProjectImportText('Task\nBuy milk, eggs\nCall Alice, Bob', { sourceHint: 'paste' });
    expect(singleColPaste.ok).toBe(true);
    if (!singleColPaste.ok || singleColPaste.kind !== 'tabular') throw new Error('expected single-column paste');
    expect(singleColPaste.headers).toEqual(['Task']);
    expect(singleColPaste.rows).toEqual([['Buy milk, eggs'], ['Call Alice, Bob']]);
    // ISO timestamp crossing UTC midnight in Asia/Ho_Chi_Minh (+07:00): 18:00Z = 01:00 next day in VN
    expect(normalizeImportDueDate('2026-05-14T18:00:00.000Z', 'Asia/Ho_Chi_Minh')).toBe('2026-05-15');
    expect(normalizeImportDueDate('2026-05-14T18:00:00.000Z', 'UTC')).toBe('2026-05-14');
    expect(guessProjectColumnMapping(['Unknown 1', 'Unknown 2'])['Unknown 1']).toBe('title');

    // Trello dueComplete: true marks card as done even in a Doing list, and emoji boundary slicing avoids lone surrogates
    const longEmojiStep = `${'a'.repeat(299)}🚀`;
    const trelloComplete = parseProjectImportText(
      JSON.stringify({
        name: 'Trello Complete Test',
        lists: [{ id: 'l1', name: 'Doing', closed: false, pos: 1 }],
        cards: [
          {
            id: 'c1',
            idList: 'l1',
            name: 'Completed early',
            closed: false,
            due: '2026-05-14T18:00:00.000Z',
            dueComplete: true,
          },
        ],
        checklists: [
          {
            id: 'cl1',
            idCard: 'c1',
            name: 'Steps',
            checkItems: [{ name: longEmojiStep, state: 'complete', pos: 1 }],
          },
        ],
      }),
      { filename: 'trello.json' },
    );
    expect(trelloComplete.ok).toBe(true);
    if (!trelloComplete.ok || trelloComplete.kind !== 'structured') throw new Error('expected trello result');
    expect(trelloComplete.tasks[0]!.status).toBe('done');
    expect(trelloComplete.tasks[0]!.dueOn).toBe('2026-05-15');
    const slicedStep = trelloComplete.tasks[0]!.checklist[0]!.text;
    expect(slicedStep.length).toBe(299);
    expect(slicedStep.endsWith('a')).toBe(true);
  });

  it('neutralizes spreadsheet formula-injection triggers and writes UTF-8 BOM rejects CSV', () => {
    expect(neutralizeFormulaCell('=CMD|\' /C calc\'!A0')).toBe("'=CMD|' /C calc'!A0");
    expect(neutralizeFormulaCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)");
    expect(neutralizeFormulaCell('-2+3')).toBe("'-2+3");
    expect(neutralizeFormulaCell('@SUM(1,2)')).toBe("'@SUM(1,2)");
    expect(neutralizeFormulaCell('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeFormulaCell('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeFormulaCell('  =HYPERLINK("http://evil")')).toBe('\'  =HYPERLINK("http://evil")');
    expect(neutralizeFormulaCell('Normal task title')).toBe('Normal task title');

    const csv = buildProjectImportRejectsCsv([
      { rowNo: 2, title: '=1+1', reasonCode: 'DUPLICATE_TITLE', detail: '@EVIL()' },
      { rowNo: 3, title: 'Bad "quoted" row', reasonCode: 'INVALID_DUE_DATE', detail: '99/99/2026' },
    ]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"\'=1+1"');
    expect(csv).toContain('"\'@EVIL()"');
    expect(csv).toContain('"Bad ""quoted"" row"');
  });

  it('enforces hard bounds on file size, paste size, 200 tasks, 12 columns, 50 labels (10/task), 50 checklist steps', () => {
    const oversizedPaste = 'a'.repeat(PROJECT_IMPORT_MAX_PASTE_BYTES + 1);
    const pasteFail = parseProjectImportText(oversizedPaste, { sourceHint: 'paste' });
    expect(pasteFail).toMatchObject({ ok: false, code: 'PASTE_TOO_LARGE' });

    const oversizedFile = 'a'.repeat(PROJECT_IMPORT_MAX_FILE_BYTES + 1);
    const fileFail = parseProjectImportText(oversizedFile, { filename: 'huge.csv' });
    expect(fileFail).toMatchObject({ ok: false, code: 'FILE_TOO_LARGE' });

    // Invalid due date on row 1 must not poison duplicate-title tracking for valid row 2
    const dedupeAfterInvalidDue = buildProjectTasksFromTable({
      headers: ['Title', 'Due Date'],
      rows: [
        ['Finalize contract', '99/99/2026'],
        ['Finalize contract', '2026-06-20'],
      ],
      columnMapping: { Title: 'title', 'Due Date': 'dueOn' },
      statusMapping: {},
      skipDuplicates: true,
      todayIso: '2026-06-01',
    });
    expect(dedupeAfterInvalidDue.tasks).toHaveLength(1);
    expect(dedupeAfterInvalidDue.tasks[0]!.dueOn).toBe('2026-06-20');
    expect(dedupeAfterInvalidDue.rejectedRows).toEqual([
      { rowNo: 1, title: 'Finalize contract', reasonCode: 'INVALID_DUE_DATE', detail: '99/99/2026' },
    ]);

    // > 200 tasks and > 12 columns in Trello JSON, including a "Done" list past position 12
    const manyLists = Array.from({ length: 15 }, (_, i) => ({
      id: `l${i}`,
      name: i === 13 ? 'Done' : `Col ${i}`,
      closed: false,
      pos: i,
    }));
    const manyLabels = Array.from({ length: 60 }, (_, i) => ({ id: `lb${i}`, name: `Tag${i}`, color: 'blue' }));
    const manyCards = Array.from({ length: 205 }, (_, i) => ({
      id: `c${i}`,
      idList: i === 0 ? 'l13' : 'l0',
      name: `Task ${i + 1}`,
      closed: false,
      pos: i,
      idLabels: manyLabels.slice(0, 15).map((l) => l.id),
    }));
    const manyCheckItems = Array.from({ length: 60 }, (_, i) => ({ name: `Step ${i}`, state: 'incomplete', pos: i }));

    const trelloRes = parseProjectImportText(
      JSON.stringify({
        name: 'Big Board',
        lists: manyLists,
        labels: manyLabels,
        cards: manyCards,
        checklists: [{ id: 'cl1', idCard: 'c1', name: 'Many', checkItems: manyCheckItems }],
      }),
      { filename: 'big.json' },
    );
    expect(trelloRes.ok).toBe(true);
    if (!trelloRes.ok || trelloRes.kind !== 'structured') throw new Error('expected trello result');
    expect(trelloRes.warnings).toContain('COLUMNS_TRUNCATED:15');
    expect(trelloRes.warnings).toContain('OVER_BATCH_LIMIT:205');
    expect(trelloRes.columns).toHaveLength(PROJECT_IMPORT_MAX_COLUMNS);
    expect(trelloRes.labels).toHaveLength(PROJECT_IMPORT_MAX_LABELS);
    // Structured parser retains parsed drafts so Step 2 preview can deduplicate before applying the 200-task batch cap
    expect(trelloRes.tasks).toHaveLength(205);
    expect(trelloRes.tasks[0]!.labels).toHaveLength(PROJECT_IMPORT_MAX_TASK_LABELS);
    expect(trelloRes.tasks[0]!.checklist).toHaveLength(PROJECT_IMPORT_MAX_CHECKLIST_STEPS);

    // Tabular builder enforces the 200-task cap strictly after duplicate removal
    const tabularOverCap = buildProjectTasksFromTable({
      headers: ['Title'],
      rows: Array.from({ length: 205 }, (_, i) => [`Unique task ${i + 1}`]),
      columnMapping: { Title: 'title' },
      statusMapping: {},
      skipDuplicates: true,
      todayIso: '2026-06-01',
    });
    expect(tabularOverCap.tasks).toHaveLength(PROJECT_IMPORT_MAX_TASKS);
    expect(tabularOverCap.rejectedRows.filter((r) => r.reasonCode === 'BATCH_LIMIT_EXCEEDED')).toHaveLength(5);

    // Card in 14th list ("Done", beyond the 12-column cap) preserves status='done' and rawStatusLabel='Done'
    const truncatedListCard = parseProjectImportText(
      JSON.stringify({
        name: 'Board 15 Lists',
        lists: manyLists,
        cards: [{ id: 'c-done', idList: 'l13', name: 'Shipped item', closed: false, pos: 1 }],
      }),
      { filename: 'board15.json' },
    );
    expect(truncatedListCard.ok).toBe(true);
    if (!truncatedListCard.ok || truncatedListCard.kind !== 'structured') {
      throw new Error('expected trello result');
    }
    expect(truncatedListCard.warnings).toContain('COLUMNS_TRUNCATED:15');
    expect(truncatedListCard.tasks[0]!.status).toBe('done');
    expect(truncatedListCard.tasks[0]!.rawStatusLabel).toBe('Done');
    expect(truncatedListCard.tasks[0]!.columnName).toBe('Done');

    // Duplicate Trello list names (including existing suffixed names and 80-char names) always deduplicate uniquely
    const longListName = 'X'.repeat(80);
    const dupListsBoard = parseProjectImportText(
      JSON.stringify({
        name: 'Dup Lists',
        lists: [
          { id: 'd1', name: 'Backlog', closed: false, pos: 1 },
          { id: 'd2', name: 'Backlog (2)', closed: false, pos: 2 },
          { id: 'd3', name: 'Backlog', closed: false, pos: 3 },
          { id: 'd4', name: longListName, closed: false, pos: 4 },
          { id: 'd5', name: longListName, closed: false, pos: 5 },
        ],
        cards: [{ id: 'dc1', idList: 'd3', name: 'Card in 3rd list', closed: false, pos: 1 }],
      }),
      { filename: 'dups.json' },
    );
    expect(dupListsBoard.ok).toBe(true);
    if (!dupListsBoard.ok || dupListsBoard.kind !== 'structured') throw new Error('expected trello result');
    const colNames = dupListsBoard.columns.map((c) => c.name);
    expect(new Set(colNames.map((n) => n.toLowerCase())).size).toBe(5);
    expect(colNames[2]).toBe('Backlog (3)');
    expect(colNames[4]!.length).toBeLessThanOrEqual(80);
    expect(colNames[4]).not.toBe(colNames[3]);

    expect(parseImportLabelsCell(Array.from({ length: 15 }, (_, i) => `L${i}`).join(','))).toHaveLength(
      PROJECT_IMPORT_MAX_TASK_LABELS,
    );
    expect(parseImportChecklistCell(Array.from({ length: 60 }, (_, i) => `Step ${i}`).join('\n'))).toHaveLength(
      PROJECT_IMPORT_MAX_CHECKLIST_STEPS,
    );
  });

  it('enforces module definition access, omitted writes, and strict Zod boundaries', () => {
    expect(projectImport.access).toEqual(['owner', 'admin', 'member']);
    expect(projectImport.risk).toBe('R1');
    expect(projectImport.writes).toBeUndefined();
    expect(projectImport.runsWhenOff).toBeUndefined();
    expect(projectImportSeats.access).toEqual(['owner', 'admin', 'member']);
    expect(projectImportSeats.runsWhenOff).toBeUndefined();

    // Must provide exactly one of targetProjectId or projectName
    expect(
      zProjectImportInput.safeParse({
        sourceFormat: 'csv',
        tasks: [{ rowNo: 1, title: 'Task 1' }],
      }).success,
    ).toBe(false);
    expect(
      zProjectImportInput.safeParse({
        sourceFormat: 'csv',
        targetProjectId: VALID_ID,
        projectName: 'Both provided',
        tasks: [{ rowNo: 1, title: 'Task 1' }],
      }).success,
    ).toBe(false);
    expect(
      zProjectImportInput.safeParse({
        sourceFormat: 'csv',
        projectName: 'Valid new project',
        tasks: [{ rowNo: 1, title: 'x'.repeat(PROJECT_IMPORT_TITLE_MAX + 1) }],
      }).success,
    ).toBe(false);
    expect(
      zProjectImportInput.safeParse({
        sourceFormat: 'csv',
        projectName: 'Valid new project',
        tasks: [{ rowNo: 1, title: 'Task 1', dueOn: '2026-06-15' }],
      }).success,
    ).toBe(true);
  });
});
