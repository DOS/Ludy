// SPDX-License-Identifier: AGPL-3.0-only
// Contract checks for project task-map limits and schemas (#2593).
import { describe, expect, it } from 'vitest';
import { contract } from '../src/contract.ts';
import {
  PROJECT_TASK_MAP_LIMIT,
  isRealCalendarDate,
  zProjectBoardInput,
  zProjectKickoffConfirmInput,
  zProjectKickoffProposeInput,
  zProjectProposedTask,
  zProjectTaskProjectsInput,
  zProjectTaskReorder,
  zProjectTasksFromNoteConfirmInput,
} from '../src/projects.ts';
import {
  PROJECT_DRAWING_CODE_PATTERN,
  zProjectDrawingCreateInput,
  zProjectDrawingListInput,
  zProjectDrawingRevisionCreateInput,
  zProjectDrawingUpdateInput,
} from '../src/projects-drawings.ts';

const taskId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('zProjectTaskProjectsInput (#2593)', () => {
  it('accepts up to PROJECT_TASK_MAP_LIMIT (500) task IDs and rejects one more', () => {
    expect(PROJECT_TASK_MAP_LIMIT).toBe(500);
    expect(
      zProjectTaskProjectsInput.safeParse({
        taskIds: Array.from({ length: PROJECT_TASK_MAP_LIMIT }, (_, i) => taskId(i + 1)),
      }).success,
    ).toBe(true);
    expect(
      zProjectTaskProjectsInput.safeParse({
        taskIds: Array.from({ length: PROJECT_TASK_MAP_LIMIT + 1 }, (_, i) => taskId(i + 1)),
      }).success,
    ).toBe(false);
  });
});

describe('zProjectProposedTask & confirm date check (#2598)', () => {
  it('accepts real calendar dates and rejects invalid dates like 2026-02-31', () => {
    expect(isRealCalendarDate('2026-11-20')).toBe(true);
    expect(isRealCalendarDate('2026-02-31')).toBe(false);
    expect(isRealCalendarDate('1999-01-01')).toBe(false);

    expect(
      zProjectProposedTask.safeParse({ title: 'Valid task', assigneePositionId: null, dueOn: '2026-11-20' }).success,
    ).toBe(true);
    expect(
      zProjectProposedTask.safeParse({ title: 'Valid null', assigneePositionId: null, dueOn: null }).success,
    ).toBe(true);
    expect(
      zProjectProposedTask.safeParse({ title: 'Bad date', assigneePositionId: null, dueOn: '2026-02-31' }).success,
    ).toBe(false);
    expect(
      zProjectTasksFromNoteConfirmInput.safeParse({
        noteId: taskId(1),
        projectId: taskId(2),
        confirmed: true,
        items: [{ title: 'Bad date', assigneePositionId: null, dueOn: '2026-02-31' }],
      }).success,
    ).toBe(false);
  });
});

describe('zProjectTaskReorder & zProjectBoardInput (#2610)', () => {
  it('validates reorder input and rejects moving a task next to itself', async () => {
    expect(
      zProjectTaskReorder.safeParse({
        projectId: taskId(1),
        taskId: taskId(2),
        place: 'before',
        anchorId: taskId(3),
      }).success,
    ).toBe(true);
    expect(
      zProjectTaskReorder.safeParse({
        projectId: taskId(1),
        taskId: taskId(2),
        place: 'after',
        anchorId: taskId(2),
      }).success,
    ).toBe(false);
    expect(
      zProjectTaskReorder.safeParse({
        projectId: taskId(1),
        taskId: taskId(2),
        place: 'top',
        anchorId: taskId(3),
      }).success,
    ).toBe(false);
    expect(
      await contract.projects.reorderTask['~orpc'].inputSchema?.['~standard'].validate({
        projectId: taskId(1),
        taskId: taskId(2),
        place: 'after',
        anchorId: taskId(2),
        idempotencyKey: taskId(9),
      }),
    ).toMatchObject({ issues: expect.any(Array) });
  });

  it('accepts optional saved-view filters and sort on board queries', () => {
    expect(
      zProjectBoardInput.safeParse({
        projectId: taskId(1),
        filters: { v: 1, all: [{ field: 'tainted', op: 'is', value: true }] },
        sort: { field: 'due', dir: 'asc' },
      }).success,
    ).toBe(true);
    expect(zProjectBoardInput.safeParse({ projectId: taskId(1), sort: null }).success).toBe(true);
  });

  it('validates kickoff-from-note contract schemas and date/priority guards (#9089)', async () => {
    expect(zProjectKickoffProposeInput.safeParse({ noteId: taskId(1) }).success).toBe(true);
    expect(
      zProjectKickoffConfirmInput.safeParse({
        noteId: taskId(1),
        source: 'ai',
        name: 'Launch Q4',
        milestones: [{ tempId: 'm-1', name: 'Phase 1', targetOn: '2026-12-01' }],
        tasks: [{ title: 'Ship landing page', milestoneTempId: 'm-1', priority: 'high', due: '2026-12-01T16:59:00.000Z' }],
      }).success,
    ).toBe(true);
    expect(
      zProjectKickoffConfirmInput.safeParse({
        noteId: taskId(1),
        source: 'deterministic',
        name: 'Bad Date',
        targetOn: '2026-02-31',
      }).success,
    ).toBe(false);
    expect(
      await contract.projects.confirmKickoffFromNote['~orpc'].inputSchema?.['~standard'].validate({
        noteId: taskId(1),
        idempotencyKey: 'kickoff-idem-1',
        source: 'deterministic',
        name: 'ORPC Kickoff',
      }),
    ).toMatchObject({ value: { noteId: taskId(1), name: 'ORPC Kickoff', linkSourceNote: true } });
  });
});

describe('projects-drawings code validation and server-side ifcFilter (#13099)', () => {
  const validSha256 = 'a'.repeat(64);
  const validStorageKey = `projects/${taskId(1)}/${taskId(2)}`;

  it('enforces ASCII no-whitespace code pattern on drawing and revision inputs', () => {
    expect(PROJECT_DRAWING_CODE_PATTERN.test('A-101')).toBe(true);

    for (const valid of ['A-101', '  arc-101  ', 'S-201.1/A+01', '+MEP_01:2,3=4']) {
      expect(
        zProjectDrawingCreateInput.safeParse({
          projectId: taskId(1),
          drawingNumber: valid,
          title: 'Plan',
        }).success,
      ).toBe(true);
      expect(
        zProjectDrawingUpdateInput.safeParse({
          projectId: taskId(1),
          drawingId: taskId(2),
          drawingNumber: valid,
        }).success,
      ).toBe(true);
      expect(
        zProjectDrawingRevisionCreateInput.safeParse({
          projectId: taskId(1),
          drawingId: taskId(2),
          revisionId: taskId(3),
          revisionCode: valid,
          storageKey: validStorageKey,
          filename: 'sheet.pdf',
          mimeType: 'application/pdf',
          byteSize: 1024,
          sha256: validSha256,
        }).success,
      ).toBe(true);
    }

    for (const invalid of ['A 101', 'Rev A', 'Bản-vẽ-1', '_A-101', 'A@101']) {
      expect(
        zProjectDrawingCreateInput.safeParse({
          projectId: taskId(1),
          drawingNumber: invalid,
          title: 'Plan',
        }).success,
      ).toBe(false);
      expect(
        zProjectDrawingUpdateInput.safeParse({
          projectId: taskId(1),
          drawingId: taskId(2),
          drawingNumber: invalid,
        }).success,
      ).toBe(false);
      expect(
        zProjectDrawingRevisionCreateInput.safeParse({
          projectId: taskId(1),
          drawingId: taskId(2),
          revisionId: taskId(3),
          revisionCode: invalid,
          storageKey: validStorageKey,
          filename: 'sheet.pdf',
          mimeType: 'application/pdf',
          byteSize: 1024,
          sha256: validSha256,
        }).success,
      ).toBe(false);
    }
  });

  it('accepts optional ifcFilter values on projects.drawings.list input', async () => {
    for (const ifcFilter of [undefined, 'all', 'has_ifc', 'missing_ifc'] as const) {
      const parsed = zProjectDrawingListInput.safeParse({
        projectId: taskId(1),
        ...(ifcFilter === undefined ? {} : { ifcFilter }),
      });
      expect(parsed.success).toBe(true);
    }
    expect(
      zProjectDrawingListInput.safeParse({
        projectId: taskId(1),
        ifcFilter: 'invalid_filter',
      }).success,
    ).toBe(false);
    expect(
      await contract.projects.drawings.list['~orpc'].inputSchema?.['~standard'].validate({
        projectId: taskId(1),
        ifcFilter: 'has_ifc',
      }),
    ).toMatchObject({ value: { projectId: taskId(1), ifcFilter: 'has_ifc', limit: 100 } });
  });
});
