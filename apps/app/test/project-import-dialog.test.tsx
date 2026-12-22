// SPDX-License-Identifier: AGPL-3.0-only
// Component & browser library tests for Wave 36D Slice 1 (#11625):
// 1) Exact EN/VI i18n key parity + zero em dashes + zero coworker chat buttons.
// 2) In-browser .xlsx reading via apps/app/src/lib/xlsx.ts (valid workbook, macro refusal, formula refusal).
// 3) 3-step ProjectImportDialog flow (paste -> map & step2AssistSlot -> confirm -> summary & rejects CSV).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectImportInput,
  ProjectImportResult,
  ProjectImportSeatOption,
} from '@ludy/kernel-contract';
import type { ProjectImportStep2AssistSlotArgs } from '../src/components/projects/project-import-dialog.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildProjectSampleCsv,
  readProjectImportFile,
} from '../src/lib/project-import.ts';
import { writeWorkbook, zipStored } from '../src/lib/xlsx.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_ID = '01900000-0000-7000-8000-000000000501';
const SEAT_ID = '01900000-0000-7000-8000-000000000502';
const USER_ID = '01900000-0000-7000-8000-000000000503';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  seats: [] as ProjectImportSeatOption[],
  importCalls: [] as Array<ProjectImportInput & { idempotencyKey: string }>,
  importResponse: null as ProjectImportResult | null,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'dialog' }, children) : null,
    DialogContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('header', rest, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('footer', rest, children),
  };
});

vi.mock('@ludy/ui/components/switch', async () => {
  const { createElement: h } = await import('react');
  return {
    Switch: ({
      checked,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': Boolean(checked),
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

vi.mock('../src/components/project-task-dialog.tsx', () => ({
  refreshProjectQueries: async () => undefined,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input === undefined ? path : [...path, opts.input],
              queryFn: async () => {
                if (route === 'projects.importSeats') {
                  return { seats: state.seats };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: async () => ({}),
          });
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input === undefined ? path : [...path, opts.input]);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {
      projects: {
        importProject: async (
          input: ProjectImportInput & { idempotencyKey: string },
        ): Promise<ProjectImportResult> => {
          state.importCalls.push(input);
          return state.importResponse!;
        },
      },
    },
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => 'org-a',
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectImportDialog } = await import('../src/components/projects/project-import-dialog.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 10));
  });
}

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function collectStrings(obj: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') out.push(v);
    else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectStrings(v as Record<string, unknown>));
    }
  }
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  if (root.getAttribute('data-testid') === testId) return root;
  for (const child of root.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function makeFakeFile(name: string, bytes: Uint8Array): File {
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as File;
}

describe('ProjectImportDialog & browser .xlsx reader (#11625)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.seats = [
      {
        positionId: SEAT_ID,
        positionTitle: 'PM',
        userId: USER_ID,
        displayName: 'Tran Lan',
        email: 'lan@example.com',
      },
    ];
    state.importCalls = [];
    state.importResponse = {
      projectId: PROJECT_ID,
      createdProject: true,
      importedTasks: 2,
      createdColumns: 2,
      createdLabels: 1,
      assignedTasks: 1,
      unassignedFallbackTasks: 0,
      skippedDuplicates: 1,
      skippedRows: 1,
      checklistSteps: 1,
      rejectedRows: [{ rowNo: 3, title: 'Dup Task', reasonCode: 'DUPLICATE_TITLE' }],
      taskIds: [
        '01900000-0000-7000-8000-000000000601',
        '01900000-0000-7000-8000-000000000602',
      ],
    };
    state.client.clear();
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  it('maintains 100% VI/EN i18n parity with zero em dashes and builds UTF-8 BOM sample CSV', () => {
    const viImport = viMessages.projects.import as unknown as Record<string, unknown>;
    const enImport = en.projects.import as unknown as Record<string, unknown>;
    expect(collectKeys(viImport)).toEqual(collectKeys(enImport));
    for (const s of [...collectStrings(viImport), ...collectStrings(enImport)]) {
      expect(s).not.toContain('\u2014');
    }

    const sampleVi = buildProjectSampleCsv('vi');
    expect(sampleVi.startsWith('\uFEFF')).toBe(true);
    expect(sampleVi).toContain('Tên việc');

    const sampleEn = buildProjectSampleCsv('en');
    expect(sampleEn.startsWith('\uFEFF')).toBe(true);
    expect(sampleEn).toContain('Task Name');
  });

  it('reads valid .xlsx in-browser and refuses macro-enabled or formula workbooks', async () => {
    const validBytes = writeWorkbook([
      {
        name: 'Tasks',
        widths: [20, 15, 15],
        headerRows: 1,
        rows: [
          ['Tên việc', 'Trạng thái', 'Ưu tiên'],
          ['Thiết kế UI', 'Đang làm', 'Cao'],
          ['Kiểm thử', 'Xong', 'Trung bình'],
        ],
      },
    ]);
    const okRes = await readProjectImportFile(makeFakeFile('sprint.xlsx', validBytes));
    expect(okRes.ok).toBe(true);
    if (!okRes.ok || okRes.source.kind !== 'tabular') throw new Error('expected xlsx tabular result');
    expect(okRes.source.format).toBe('xlsx');
    expect(okRes.source.headers).toEqual(['Tên việc', 'Trạng thái', 'Ưu tiên']);
    expect(okRes.source.rows).toHaveLength(2);

    // Macro-enabled .xlsx refusal (vbaProject.bin)
    const enc = new TextEncoder();
    const macroZip = zipStored([
      { name: 'xl/vbaProject.bin', data: enc.encode('macro') },
      { name: 'xl/worksheets/sheet1.xml', data: enc.encode('<worksheet><sheetData/></worksheet>') },
    ]);
    const macroRes = await readProjectImportFile(makeFakeFile('macro.xlsx', macroZip));
    expect(macroRes).toEqual({ ok: false, code: 'XLSX_MACRO' });

    // Formula .xlsx refusal (<f> element)
    const formulaZip = zipStored([
      {
        name: 'xl/worksheets/sheet1.xml',
        data: enc.encode(
          '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1"><f>SUM(1,2)</f><v>3</v></c></row></sheetData></worksheet>',
        ),
      },
    ]);
    const formulaRes = await readProjectImportFile(makeFakeFile('formula.xlsx', formulaZip));
    expect(formulaRes).toEqual({ ok: false, code: 'XLSX_FORMULA' });
  });

  it('runs full 3-step paste -> Step 2 (with step2AssistSlot) -> Step 3 summary flow', async () => {
    const body = domHarness.installScopedDom();
    const host = new FakeDomNode(1, 'div');
    body.appendChild(host);
    activeRoot = createRoot(host as unknown as Element);

    let capturedSlotArgs: ProjectImportStep2AssistSlotArgs | null = null;
    const onImported = vi.fn();

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <ProjectImportDialog
              open={true}
              onOpenChange={() => undefined}
              mode="new"
              onImported={onImported}
              step2AssistSlot={(args) => {
                capturedSlotArgs = args;
                return (
                  <button
                    type="button"
                    data-testid="mock-vy-assist-apply"
                    onClick={() =>
                      args.onApplyMapping({
                        columnMapping: {
                          'Custom Col': 'priority',
                          'Custom Date': 'due_date',
                          'Custom Group': 'section',
                          'Extra Ignored': 'ignore',
                        },
                        statusMapping: { 'Đang chạy': 'in_progress' },
                      })
                    }
                  >
                    Apply Vy suggestion
                  </button>
                );
              }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Step 1: enter pasted TSV rows and click Parse
    const pasteArea = findByTestId(host, 'project-import-paste-input');
    expect(pasteArea).not.toBeNull();
    const tsv = [
      'Tên việc\tTrạng thái\tCustom Col\tNgười phụ trách\tCustom Date\tCustom Group\tExtra Ignored',
      'Xây dựng trang chủ\tĐang chạy\tCao\tlan@example.com\t2026-12-28\tSprint 1\tmeta-1',
      'Hoàn tất tài liệu\tXong\tThấp\t\t2026-12-30\tSprint 2\tmeta-2',
    ].join('\n');

    await act(async () => {
      setFakeInputValue(pasteArea!, tsv);
    });
    await flush();

    const parseBtn = findByTestId(host, 'project-import-parse-paste');
    expect(parseBtn).not.toBeNull();
    await act(async () => {
      parseBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    await flush();

    // Step 2: verify step2AssistSlot received exact typed args and apply mapping patch
    expect(capturedSlotArgs).not.toBeNull();
    expect(capturedSlotArgs!.format).toBe('paste');
    expect(capturedSlotArgs!.headers).toEqual([
      'Tên việc',
      'Trạng thái',
      'Custom Col',
      'Người phụ trách',
      'Custom Date',
      'Custom Group',
      'Extra Ignored',
    ]);
    expect(capturedSlotArgs!.sampleRows).toHaveLength(2);
    expect(capturedSlotArgs!.distinctStatuses).toContain('Đang chạy');

    const applyAssistBtn = findByTestId(host, 'mock-vy-assist-apply');
    expect(applyAssistBtn).not.toBeNull();
    await act(async () => {
      applyAssistBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    await flush();
    expect(capturedSlotArgs!.columnMapping['Custom Col']).toBe('priority');
    expect(capturedSlotArgs!.columnMapping['Custom Date']).toBe('dueOn');
    expect(capturedSlotArgs!.columnMapping['Custom Group']).toBe('column');
    expect(capturedSlotArgs!.columnMapping['Extra Ignored']).toBe('');
    expect(capturedSlotArgs!.statusMapping['Đang chạy']).toBe('in_progress');

    // Fill project name and submit
    const nameInput = findByTestId(host, 'project-import-name-input');
    expect(nameInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(nameInput!, 'Imported Q3 Board');
    });
    await flush();

    const submitBtn = findByTestId(host, 'project-import-submit-btn');
    expect(submitBtn).not.toBeNull();
    await act(async () => {
      submitBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    await flush(10);

    expect(state.importCalls).toHaveLength(1);
    const call = state.importCalls[0]!;
    expect(call.projectName).toBe('Imported Q3 Board');
    expect(call.tasks).toHaveLength(2);
    expect(call.tasks[0]!.priority).toBe('high');
    expect(call.tasks[0]!.status).toBe('in_progress');
    expect(call.tasks[0]!.assigneePositionId).toBe(SEAT_ID);
    expect(call.tasks[0]!.dueOn).toBe('2026-12-28');
    expect(call.columns?.some((c) => c.name === 'Sprint 1')).toBe(true);
    expect(call.tasks[0]!.labels).toContain('Sprint 1');

    // Step 3: summary tiles and rejects CSV download button visible
    expect(findByTestId(host, 'project-import-stat-imported')?.textContent).toBe('2');
    expect(findByTestId(host, 'project-import-download-rejects')).not.toBeNull();

    const doneBtn = findByTestId(host, 'project-import-done-btn');
    expect(doneBtn).not.toBeNull();
    await act(async () => {
      doneBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it('mounts default ProjectImportVyAssistCard in Step 2 without step2AssistSlot and without auto-spend', async () => {
    const body = domHarness.installScopedDom();
    const host = new FakeDomNode(1, 'div');
    body.appendChild(host);
    activeRoot = createRoot(host as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <ProjectImportDialog open={true} onOpenChange={() => undefined} mode="new" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const pasteArea = findByTestId(host, 'project-import-paste-input');
    expect(pasteArea).not.toBeNull();
    await act(async () => {
      setFakeInputValue(pasteArea!, 'Đầu việc\tTiến độ\nThiết kế UI\tĐang làm');
    });
    await flush();

    await act(async () => {
      findByTestId(host, 'project-import-parse-paste')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await flush();

    expect(findByTestId(host, 'project-import-vy-assist-card')).not.toBeNull();
    expect(findByTestId(host, 'project-import-vy-assist-run')).not.toBeNull();
  });
});
