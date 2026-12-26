// SPDX-License-Identifier: AGPL-3.0-only
// Wave 39B Slice 2 (#12337): Unit, SSR, and mounted DOM tests for:
//   - project-site-logs.ts (PNG/JPEG/WebP <= 10 MiB file validation, authenticated oRPC
//     wrappers, multipart upload & blob fetch, public portal POST-only photo fetch with
//     header-only token, zero credentials: 'include', and strict OTP/error status mapping)
//   - ProjectSiteLogsPanel (KPI strip, status/visibility/date filters, chronological list,
//     create/edit form + PROJECT_SITE_LOG_DATE_EXISTS inline error, publish with
//     expectedUpdatedAt + 409 CONFLICT recovery, delete confirmation, internal-only
//     blockers/safetyNotes badges, photo upload validation/cap at 20 photos, photo edit/delete,
//     Before vs. After comparison, lightbox + URL.revokeObjectURL cleanup, advisorSlot)
//   - ProjectPortalSiteLogs & PublicPortalView (POST-only header-token photo fetch, zero
//     query tokens, 401 OTP expiry callback, URL.revokeObjectURL on token change & unmount,
//     Before vs. After highlight, strict exclusion of internal blockers/safetyNotes)
//   - VI/EN i18n parity, zero em/en dashes, zero coworker-chat copy, closeLabel & no-caps checks.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
  PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG,
  type ProjectPortalPublicSiteLog,
  type ProjectPortalPublicSiteLogPhoto,
  type ProjectPortalPublicViewOpen,
  type ProjectSiteLogDetail,
  type ProjectSiteLogItem,
  type ProjectSiteLogListResult,
  type ProjectSiteLogPhotoItem,
  type ProjectSiteLogSummary,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';
import {
  createProjectSiteLog,
  deleteProjectSiteLog,
  deleteProjectSiteLogPhoto,
  fetchProjectSiteLogPhotoBlob,
  getProjectSiteLog,
  listProjectSiteLogs,
  portalSiteLogPhoto,
  publishProjectSiteLog,
  updateProjectSiteLog,
  updateProjectSiteLogPhoto,
  uploadProjectSiteLogPhoto,
  validateProjectSiteLogPhotoFile,
  type ProjectSiteLogsRpcClient,
} from '../src/lib/project-site-logs.ts';
import { forgetPortalSessionToken, rememberPortalSessionToken } from '../src/lib/project-portal.ts';
import { parseProjectViewParam } from '../src/lib/projects.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  createCalls: [] as Array<Record<string, unknown>>,
  updateCalls: [] as Array<Record<string, unknown>>,
  publishCalls: [] as Array<Record<string, unknown>>,
  deleteCalls: [] as Array<Record<string, unknown>>,
  photoUpdateCalls: [] as Array<Record<string, unknown>>,
  photoDeleteCalls: [] as Array<Record<string, unknown>>,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  createError: null as unknown,
  publishError: null as unknown,
  deleteError: null as unknown,
  queryHandler: null as ((path: string, input: unknown) => Promise<unknown>) | null,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes', 'finance'] }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcState.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => 'demo-org',
  setCurrentOrg: () => undefined,
  apiFetch: async () => new Response(new Blob(['img'], { type: 'image/png' }), { status: 200 }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

vi.mock('@ludy/ui/components/switch', () => ({
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    [key: string]: unknown;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onClick={() => onCheckedChange?.(!checked)}
      {...rest}
    />
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const fullPath = path.join('.');
            return {
              queryKey: ['orpc', ...path, args?.input ?? {}],
              queryFn: async () =>
                rpcState.queryHandler ? rpcState.queryHandler(fullPath, args?.input) : {},
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            return {
              ...opts,
              mutationFn: async (input: Record<string, unknown>) => {
                if (fullPath === 'projects.siteLogs.create') {
                  rpcState.createCalls.push(input);
                  if (rpcState.createError) throw rpcState.createError;
                  const created = sampleSiteLogItem({
                    id: LOG_2_ID,
                    logDate: String(input.logDate ?? '2026-12-24'),
                    title: String(input.title ?? 'Nhật ký mới'),
                  });
                  return { siteLog: created, summary: sampleSummary([created]) };
                }
                if (fullPath === 'projects.siteLogs.update') {
                  rpcState.updateCalls.push(input);
                  const updated = sampleSiteLogItem({
                    id: String(input.siteLogId ?? LOG_1_ID),
                    title: input.title ? String(input.title) : 'Hoàn thiện mặt tiền tầng 1',
                    portalVisible:
                      typeof input.portalVisible === 'boolean' ? input.portalVisible : true,
                  });
                  return { siteLog: updated, summary: sampleSummary([updated]) };
                }
                if (fullPath === 'projects.siteLogs.publish') {
                  rpcState.publishCalls.push(input);
                  if (rpcState.publishError) throw rpcState.publishError;
                  const nextStatus = input.status === 'published' ? 'published' : 'draft';
                  const updated = sampleSiteLogItem({
                    id: String(input.siteLogId ?? LOG_1_ID),
                    status: nextStatus,
                    publishedAt: nextStatus === 'published' ? '2026-12-24T09:00:00Z' : null,
                  });
                  return { siteLog: updated, summary: sampleSummary([updated]) };
                }
                if (fullPath === 'projects.siteLogs.delete') {
                  rpcState.deleteCalls.push(input);
                  if (rpcState.deleteError) throw rpcState.deleteError;
                  return {
                    projectId: String(input.projectId ?? PROJECT_ID),
                    siteLogId: String(input.siteLogId ?? LOG_1_ID),
                    deleted: true,
                    storageKeys: [],
                    summary: sampleSummary([]),
                  };
                }
                if (fullPath === 'projects.siteLogs.photoUpdate') {
                  rpcState.photoUpdateCalls.push(input);
                  return {
                    photo: samplePhotoItem({
                      id: String(input.photoId ?? PHOTO_BEFORE_ID),
                      photoKind:
                        (input.photoKind as ProjectSiteLogPhotoItem['photoKind']) ?? 'before',
                      caption:
                        typeof input.caption === 'string'
                          ? input.caption
                          : 'Tường trước khi trát',
                      portalVisible:
                        typeof input.portalVisible === 'boolean' ? input.portalVisible : true,
                    }),
                  };
                }
                if (fullPath === 'projects.siteLogs.photoDelete') {
                  rpcState.photoDeleteCalls.push(input);
                  return {
                    projectId: String(input.projectId ?? PROJECT_ID),
                    siteLogId: String(input.siteLogId ?? LOG_1_ID),
                    photoId: String(input.photoId ?? PHOTO_BEFORE_ID),
                    deleted: true,
                    storageKey: 'projects/site-logs/photo-1.png',
                  };
                }
                return {};
              },
            };
          };
        }
        return makeProxy([...path, prop]);
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    queryClient: rpcState.queryClient,
    errorMessage: (err: unknown) =>
      err instanceof Error ? err.message : 'Unexpected site log error',
  };
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  if (node.tagName === 'SELECT') {
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    return;
  }
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectSiteLogsPanel } = await import(
  '../src/components/projects/project-site-logs-panel.tsx'
);
const { ProjectPortalSiteLogs } = await import(
  '../src/components/projects/project-portal-site-logs.tsx'
);
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const PROJECT_ID = '01900000-0000-7000-8000-000000039b01';
const LOG_1_ID = '01900000-0000-7000-8000-000000039b11';
const LOG_2_ID = '01900000-0000-7000-8000-000000039b12';
const PHOTO_BEFORE_ID = '01900000-0000-7000-8000-000000039b21';
const PHOTO_AFTER_ID = '01900000-0000-7000-8000-000000039b22';
const PHOTO_PROGRESS_ID = '01900000-0000-7000-8000-000000039b23';
const USER_1_ID = '01900000-0000-7000-8000-000000039b51';
const PORTAL_TOKEN = 'B'.repeat(43);
const PORTAL_TOKEN_ALT = 'C'.repeat(43);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={rpcState.queryClient}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const asFetch = (
  fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch => fn as unknown as typeof fetch;

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 0));
    await Promise.resolve();
  }
}

async function waitForAct(check: () => boolean, maxTicks = 25): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 0));
      await Promise.resolve();
    });
  }
}

function samplePhotoItem(
  overrides: Partial<ProjectSiteLogPhotoItem> = {},
): ProjectSiteLogPhotoItem {
  return {
    id: PHOTO_BEFORE_ID,
    projectId: PROJECT_ID,
    siteLogId: LOG_1_ID,
    photoKind: 'before',
    caption: 'Mặt tường trước khi xử lý chống thấm',
    sortOrder: 0,
    filename: 'before-wall.png',
    contentType: 'image/png',
    sizeBytes: 512_000,
    sha256: 'a'.repeat(64),
    portalVisible: true,
    uploadedBy: USER_1_ID,
    uploadedByName: 'Kỹ sư Minh',
    createdAt: '2026-12-23T08:00:00Z',
    ...overrides,
  };
}

function sampleSiteLogItem(
  overrides: Partial<ProjectSiteLogItem> = {},
): ProjectSiteLogItem {
  const photos = overrides.photos ?? [
    samplePhotoItem({
      id: PHOTO_BEFORE_ID,
      photoKind: 'before',
      caption: 'Mặt tường trước khi xử lý chống thấm',
      filename: 'before-wall.png',
      portalVisible: true,
    }),
    samplePhotoItem({
      id: PHOTO_AFTER_ID,
      photoKind: 'after',
      caption: 'Mặt tường sau khi hoàn thiện chống thấm 2 lớp',
      filename: 'after-wall.jpg',
      contentType: 'image/jpeg',
      sortOrder: 1,
      portalVisible: true,
    }),
    samplePhotoItem({
      id: PHOTO_PROGRESS_ID,
      photoKind: 'issue',
      caption: 'Khe nứt kỹ thuật góc kỹ thuật cần theo dõi nội bộ',
      filename: 'issue-corner.webp',
      contentType: 'image/webp',
      sortOrder: 2,
      portalVisible: false,
    }),
  ];
  return {
    id: LOG_1_ID,
    projectId: PROJECT_ID,
    logDate: '2026-12-23',
    title: 'Hoàn thiện chống thấm sân thượng tầng 3',
    summary: 'Thời tiết thuận lợi, đội thi công hoàn thành 100% lớp phủ sân thượng.',
    weather: 'sunny',
    crewCount: 12,
    workCompleted: '- Vệ sinh bề mặt bê tông 120 m2\n- Thi công 2 lớp chống thấm Sika',
    blockers: 'SECRET_INTERNAL_BLOCKER: Thiếu 5 bao keo chà ron màu xám.',
    safetyNotes: 'SECRET_INTERNAL_SAFETY: Nhắc tổ điện mang dây an toàn khi đứng mép mái.',
    status: 'draft',
    portalVisible: false,
    publishedAt: null,
    createdBy: USER_1_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-23T07:30:00Z',
    updatedAt: '2026-12-23T17:15:00Z',
    photos,
    ...overrides,
  };
}

function sampleSummary(items: ProjectSiteLogItem[] = [sampleSiteLogItem()]): ProjectSiteLogSummary {
  const allPhotos = items.flatMap((l) => l.photos);
  return {
    totalLogs: items.length,
    publishedCount: items.filter((l) => l.status === 'published').length,
    portalVisibleCount: items.filter((l) => l.status === 'published' && l.portalVisible).length,
    photoCount: allPhotos.length,
    beforeCount: allPhotos.filter((p) => p.photoKind === 'before').length,
    afterCount: allPhotos.filter((p) => p.photoKind === 'after').length,
  };
}

function sampleListResult(
  items: ProjectSiteLogItem[] = [sampleSiteLogItem()],
  canManage = true,
): ProjectSiteLogListResult {
  return {
    projectId: PROJECT_ID,
    items,
    summary: sampleSummary(items),
    canManage,
  };
}

function sampleDetailResult(
  overrides: Partial<ProjectSiteLogDetail> = {},
): ProjectSiteLogDetail {
  return {
    siteLog: sampleSiteLogItem(),
    canEdit: true,
    canManage: true,
    ...overrides,
  };
}

function samplePortalPhoto(
  overrides: Partial<ProjectPortalPublicSiteLogPhoto> = {},
): ProjectPortalPublicSiteLogPhoto {
  return {
    id: PHOTO_BEFORE_ID,
    photoKind: 'before',
    caption: 'Sân thượng trước khi phủ chống thấm',
    sortOrder: 0,
    filename: 'before-roof.png',
    contentType: 'image/png',
    sizeBytes: 420_000,
    createdAt: '2026-12-23T08:00:00Z',
    ...overrides,
  };
}

function samplePortalSiteLog(
  overrides: Partial<ProjectPortalPublicSiteLog> = {},
): ProjectPortalPublicSiteLog {
  return {
    id: LOG_1_ID,
    logDate: '2026-12-23',
    title: 'Hoàn thiện chống thấm sân thượng tầng 3',
    summary: 'Thi công đúng tiến độ, thời tiết khô ráo.',
    weather: 'sunny',
    crewCount: 12,
    workCompleted: 'Phủ hoàn thiện 2 lớp chống thấm cho toàn bộ sàn 120 m2.',
    publishedAt: '2026-12-23T17:30:00Z',
    photos: [
      samplePortalPhoto({ id: PHOTO_BEFORE_ID, photoKind: 'before', caption: 'Trước thi công' }),
      samplePortalPhoto({
        id: PHOTO_AFTER_ID,
        photoKind: 'after',
        caption: 'Sau thi công',
        filename: 'after-roof.jpg',
        contentType: 'image/jpeg',
        sortOrder: 1,
      }),
    ],
    ...overrides,
  };
}

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function collectStrings(obj: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectStrings(v as Record<string, unknown>));
    }
  }
  return out;
}

describe('Wave 39B Slice 2 (#12337): project-site-logs.ts helpers', () => {
  afterEach(() => {
    forgetPortalSessionToken(PORTAL_TOKEN);
  });

  it('validates PNG/JPEG/WebP <= 10 MiB and rejects SVG/HTML/PDF/empty/oversize files', () => {
    expect(validateProjectSiteLogPhotoFile({ name: 'site.png', type: 'image/png', size: 1024 })).toEqual({
      ok: true,
    });
    expect(validateProjectSiteLogPhotoFile({ name: 'site.jpg', type: 'image/jpg', size: 1024 })).toEqual({
      ok: true,
    });
    expect(validateProjectSiteLogPhotoFile({ name: 'site.webp', type: 'image/webp', size: 2048 })).toEqual({
      ok: true,
    });
    expect(validateProjectSiteLogPhotoFile({ name: 'empty.png', type: 'image/png', size: 0 })).toEqual({
      ok: false,
      reason: 'empty',
    });
    expect(
      validateProjectSiteLogPhotoFile({
        name: 'huge.jpg',
        type: 'image/jpeg',
        size: PROJECT_SITE_LOG_PHOTO_MAX_BYTES + 1,
      }),
    ).toEqual({
      ok: false,
      reason: 'tooLarge',
    });
    expect(
      validateProjectSiteLogPhotoFile({ name: 'vector.svg', type: 'image/svg+xml', size: 512 }),
    ).toEqual({
      ok: false,
      reason: 'blockedExtension',
    });
    expect(
      validateProjectSiteLogPhotoFile({ name: 'xss.html', type: 'text/html', size: 512 }),
    ).toEqual({
      ok: false,
      reason: 'blockedExtension',
    });
    expect(
      validateProjectSiteLogPhotoFile({ name: 'doc.pdf', type: 'application/pdf', size: 1024 }),
    ).toEqual({
      ok: false,
      reason: 'unsupportedType',
    });
  });

  it('forwards authenticated oRPC wrappers with idempotencyKey', async () => {
    const mockRpc: ProjectSiteLogsRpcClient = {
      list: vi.fn(async () => sampleListResult()),
      get: vi.fn(async () => sampleDetailResult()),
      create: vi.fn(async () => ({ siteLog: sampleSiteLogItem(), summary: sampleSummary() })),
      update: vi.fn(async () => ({ siteLog: sampleSiteLogItem(), summary: sampleSummary() })),
      publish: vi.fn(async () => ({ siteLog: sampleSiteLogItem(), summary: sampleSummary() })),
      delete: vi.fn(async () => ({
        projectId: PROJECT_ID,
        siteLogId: LOG_1_ID,
        deleted: true,
        storageKeys: [],
        summary: sampleSummary([]),
      })),
      photoUpdate: vi.fn(async () => ({ photo: samplePhotoItem() })),
      photoDelete: vi.fn(async () => ({
        projectId: PROJECT_ID,
        siteLogId: LOG_1_ID,
        photoId: PHOTO_BEFORE_ID,
        deleted: true,
        storageKey: 'key',
      })),
    };

    await listProjectSiteLogs({ projectId: PROJECT_ID, limit: 50 }, mockRpc);
    await getProjectSiteLog({ projectId: PROJECT_ID, siteLogId: LOG_1_ID }, mockRpc);
    await createProjectSiteLog(
      {
        projectId: PROJECT_ID,
        logDate: '2026-12-23',
        title: 'Nhật ký thi công',
        weather: 'sunny',
        crewCount: 8,
        summary: '',
        workCompleted: '',
        blockers: '',
        safetyNotes: '',
        status: 'draft',
        portalVisible: false,
      },
      mockRpc,
    );
    await updateProjectSiteLog({ projectId: PROJECT_ID, siteLogId: LOG_1_ID, title: 'Cập nhật' }, mockRpc);
    await publishProjectSiteLog(
      {
        projectId: PROJECT_ID,
        siteLogId: LOG_1_ID,
        status: 'published',
        expectedUpdatedAt: '2026-12-23T17:15:00Z',
      },
      mockRpc,
    );
    await deleteProjectSiteLog({ projectId: PROJECT_ID, siteLogId: LOG_1_ID }, mockRpc);
    await updateProjectSiteLogPhoto(
      { projectId: PROJECT_ID, siteLogId: LOG_1_ID, photoId: PHOTO_BEFORE_ID, photoKind: 'after' },
      mockRpc,
    );
    await deleteProjectSiteLogPhoto(
      { projectId: PROJECT_ID, siteLogId: LOG_1_ID, photoId: PHOTO_BEFORE_ID },
      mockRpc,
    );

    expect(mockRpc.list).toHaveBeenCalledTimes(1);
    expect(mockRpc.get).toHaveBeenCalledTimes(1);
    expect(mockRpc.create).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID, idempotencyKey: expect.any(String) }),
    );
    expect(mockRpc.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedUpdatedAt: '2026-12-23T17:15:00Z',
        idempotencyKey: expect.any(String),
      }),
    );
    expect(mockRpc.photoUpdate).toHaveBeenCalledTimes(1);
    expect(mockRpc.photoDelete).toHaveBeenCalledTimes(1);
  });

  it('uploads site log photos via multipart FormData and validates blob downloads', async () => {
    let capturedPath = '';
    let capturedForm: FormData | null = null;
    const doApiFetch = async (path: string, init?: RequestInit) => {
      capturedPath = path;
      capturedForm = init?.body as FormData;
      return new Response(JSON.stringify({ photo: samplePhotoItem() }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    };

    const file = new File([new Uint8Array([1, 2, 3])], 'roof.png', { type: 'image/png' });
    const res = await uploadProjectSiteLogPhoto({
      projectId: PROJECT_ID,
      siteLogId: LOG_1_ID,
      file,
      photoKind: 'before',
      caption: 'Góc mái phía Đông',
      sortOrder: 2,
      portalVisible: true,
      doApiFetch,
    });
    expect(res.photo.id).toBe(PHOTO_BEFORE_ID);
    expect(capturedPath).toBe(`/api/projects/${PROJECT_ID}/site-logs/${LOG_1_ID}/photos`);
    expect(capturedForm!.get('photoKind')).toBe('before');
    expect(capturedForm!.get('caption')).toBe('Góc mái phía Đông');
    expect(capturedForm!.get('sortOrder')).toBe('2');
    expect(capturedForm!.get('portalVisible')).toBe('true');

    await expect(
      fetchProjectSiteLogPhotoBlob({
        photoId: PHOTO_BEFORE_ID,
        doApiFetch: async () =>
          new Response('<svg></svg>', {
            status: 200,
            headers: { 'content-type': 'image/svg+xml' },
          }),
      }),
    ).rejects.toThrow('UNSUPPORTED_FILE_TYPE');
  });

  it('fetches public portal photos strictly via POST with header-only token and never credentials:include', async () => {
    rememberPortalSessionToken(PORTAL_TOKEN, 'sess-token-xyz');
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

    const result = await portalSiteLogPhoto(
      { token: PORTAL_TOKEN, photoId: PHOTO_BEFORE_ID },
      asFetch(async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }),
    );

    expect(result.kind).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.ludy.test/api/projects/portal/site-log/photo');
    expect(calls[0]!.url).not.toContain(PORTAL_TOKEN);
    expect(calls[0]!.init?.method).toBe('POST');
    expect(calls[0]!.init?.credentials).toBeUndefined();
    expect(calls[0]!.init?.referrerPolicy).toBe('no-referrer');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers[PORTAL_TOKEN_HEADER]).toBe(PORTAL_TOKEN);
    expect(headers[PORTAL_SESSION_HEADER]).toBe('sess-token-xyz');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ photoId: PHOTO_BEFORE_ID });

    // 401 -> otpRequired
    const otpRes = await portalSiteLogPhoto(
      { token: PORTAL_TOKEN, photoId: PHOTO_BEFORE_ID },
      asFetch(async () => new Response(JSON.stringify({ code: 'PORTAL_OTP_REQUIRED' }), { status: 401 })),
    );
    expect(otpRes).toEqual({ kind: 'otpRequired' });

    // 429 -> rateLimited
    const rateRes = await portalSiteLogPhoto(
      { token: PORTAL_TOKEN, photoId: PHOTO_BEFORE_ID },
      asFetch(async () => new Response('', { status: 429 })),
    );
    expect(rateRes).toEqual({ kind: 'rateLimited' });

    // Unsafe SVG content-type -> unsupportedType
    const svgRes = await portalSiteLogPhoto(
      { token: PORTAL_TOKEN, photoId: PHOTO_BEFORE_ID },
      asFetch(
        async () =>
          new Response('<svg />', { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
      ),
    );
    expect(svgRes).toEqual({ kind: 'unsupportedType' });
  });
});

describe('Wave 39B Slice 2 (#12337): ProjectSiteLogsPanel internal studio UI', () => {
  const domHarness = createScopedDomHarness();
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let origCreateObjectURL: typeof URL.createObjectURL;
  let origRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(() => {
    rpcState.queryClient.clear();
    rpcState.createCalls = [];
    rpcState.updateCalls = [];
    rpcState.publishCalls = [];
    rpcState.deleteCalls = [];
    rpcState.photoUpdateCalls = [];
    rpcState.photoDeleteCalls = [];
    rpcState.toastCalls = [];
    rpcState.createError = null;
    rpcState.publishError = null;
    rpcState.deleteError = null;
    rpcState.queryHandler = null;
    createdUrls = [];
    revokedUrls = [];
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    let counter = 0;
    URL.createObjectURL = vi.fn(() => {
      counter += 1;
      const url = `blob:site-log-internal-${counter}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
  });

  afterEach(async () => {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    await domHarness.teardownScopedDom();
  });

  it('renders KPI strip, filters, internal-only badges, Before/After compare, and advisorSlot in SSR', () => {
    const log = sampleSiteLogItem({ status: 'published', portalVisible: true });
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSiteLogsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Biệt thự Thảo Điền"
          projectStatus="active"
          canWrite={true}
          canManage={true}
          initialListData={sampleListResult([log], true)}
          initialDetailData={sampleDetailResult({ siteLog: log })}
          advisorSlot={<div data-testid="vy-site-log-advisor-stub">Vy Weekly Field Progress</div>}
        />,
      ),
    );

    expect(html).toContain('data-testid="site-logs-kpi-strip"');
    expect(html).toContain('data-testid="site-logs-advisor-slot"');
    expect(html).toContain('Vy Weekly Field Progress');
    expect(html).toContain('data-testid="site-log-internal-notes-box"');
    expect(html).toContain('SECRET_INTERNAL_BLOCKER');
    expect(html).toContain('SECRET_INTERNAL_SAFETY');
    expect(html).toContain('data-testid="site-log-before-after-compare"');
    expect(html).toContain('1 trước / 1 sau');
  });

  it('handles create + PROJECT_SITE_LOG_DATE_EXISTS, publish with expectedUpdatedAt + 409 CONFLICT, photo edit/delete, lightbox, and URL revocation', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const log1 = sampleSiteLogItem({ status: 'published', portalVisible: true, publishedAt: '2026-12-23T17:30:00Z' });
    const log2PhotoId = '01900000-0000-7000-8000-000000039b99';
    const log2 = sampleSiteLogItem({
      id: LOG_2_ID,
      logDate: '2026-12-24',
      title: 'Nhật ký mới tạo',
      status: 'draft',
      portalVisible: false,
      publishedAt: null,
      photos: [
        samplePhotoItem({
          id: log2PhotoId,
          siteLogId: LOG_2_ID,
          photoKind: 'progress',
          caption: 'Ảnh thi công ngày 24',
          filename: 'day24.png',
          portalVisible: false,
        }),
      ],
    });
    let currentItems = [log1];
    rpcState.queryHandler = async (path, input) => {
      if (path === 'projects.siteLogs.list') return sampleListResult(currentItems, true);
      if (path === 'projects.siteLogs.get') {
        const reqId = (input as { siteLogId?: string } | undefined)?.siteLogId;
        const found = currentItems.find((item) => item.id === reqId) ?? currentItems[0]!;
        return sampleDetailResult({ siteLog: found });
      }
      return {};
    };

    const fetchedPhotoPaths: string[] = [];
    const doApiFetch = vi.fn(async (path: string) => {
      fetchedPhotoPaths.push(path);
      return new Response(new Blob(['img-data'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSiteLogsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Biệt thự Thảo Điền"
            projectStatus="active"
            canWrite={true}
            canManage={true}
            initialListData={sampleListResult([log1], true)}
            initialDetailData={sampleDetailResult({ siteLog: log1 })}
            doApiFetch={doApiFetch}
          />,
        ),
      );
    });

    // Wait outside initial render act() for async Response.blob() photo previews
    await waitForAct(() => createdUrls.length >= 3);
    expect(createdUrls.length).toBe(3);

    // 1. Create dialog -> simulate PROJECT_SITE_LOG_DATE_EXISTS inline error
    await act(async () => {
      container.querySelector('[data-testid="site-logs-create-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const titleInput = container.querySelector('[data-testid="site-log-form-title"]');
    expect(titleInput).not.toBeNull();

    rpcState.createError = { code: 'PROJECT_SITE_LOG_DATE_EXISTS', message: 'Duplicate date' };
    await act(async () => {
      setFakeInputValue(titleInput!, 'Nhật ký trùng ngày');
      await flushAsync();
    });
    await act(async () => {
      titleInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="site-log-date-exists-error"]')).not.toBeNull();

    // Clear error and create successfully -> verify newly created log stays selected & its photo loads
    rpcState.createError = null;
    currentItems = [log2, log1];
    await act(async () => {
      titleInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.createCalls).toHaveLength(2);
    expect(rpcState.createCalls[1]?.portalVisible).toBe(false);
    await waitForAct(
      () =>
        container.querySelector(`[data-testid="site-log-card-${LOG_2_ID}"]`)?.getAttribute('aria-current') ===
        'true',
    );
    expect(
      container.querySelector(`[data-testid="site-log-card-${LOG_2_ID}"]`)?.getAttribute('aria-current'),
    ).toBe('true');
    await waitForAct(() => fetchedPhotoPaths.some((p) => p.includes(log2PhotoId)));
    expect(fetchedPhotoPaths.some((p) => p.includes(log2PhotoId))).toBe(true);

    // Switch back to Log 1 (published + portalVisible: true) to test unpublish invariant + 409 CONFLICT + photos
    await act(async () => {
      container.querySelector(`[data-testid="site-log-card-${LOG_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    await waitForAct(() => container.querySelector('[data-testid="site-log-publish-btn"]') !== null);

    // 2. Unpublish with expectedUpdatedAt -> simulate 409 CONFLICT first
    rpcState.publishError = { code: 'CONFLICT', status: 409, message: 'Stale log' };
    await act(async () => {
      container.querySelector('[data-testid="site-log-publish-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.publishCalls).toHaveLength(1);
    expect(rpcState.publishCalls[0]?.expectedUpdatedAt).toBe(log1.updatedAt);
    expect(rpcState.publishCalls[0]?.status).toBe('draft');
    // Unpublishing a portal-visible log MUST clear portalVisible to false (avoiding HTTP 422)
    expect(rpcState.publishCalls[0]?.portalVisible).toBe(false);
    expect(container.querySelector('[data-testid="site-log-conflict-alert"]')).not.toBeNull();

    // Refresh clears conflict and retry unpublish succeeds
    await act(async () => {
      container.querySelector('[data-testid="site-log-conflict-refresh-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="site-log-conflict-alert"]')).toBeNull();

    rpcState.publishError = null;
    await act(async () => {
      container.querySelector('[data-testid="site-log-publish-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.publishCalls).toHaveLength(2);
    expect(rpcState.publishCalls[1]?.status).toBe('draft');
    expect(rpcState.publishCalls[1]?.portalVisible).toBe(false);

    // 3. Quick photo portal visibility toggle + photo delete
    await act(async () => {
      container
        .querySelector(`[data-testid="site-log-photo-portal-toggle-${PHOTO_PROGRESS_ID}"]`)!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(rpcState.photoUpdateCalls).toHaveLength(1);
    expect(rpcState.photoUpdateCalls[0]?.portalVisible).toBe(true);

    await act(async () => {
      container
        .querySelector(`[data-testid="site-log-photo-delete-btn-${PHOTO_PROGRESS_ID}"]`)!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    await act(async () => {
      container
        .querySelector(`[data-testid="site-log-photo-delete-confirm-${PHOTO_PROGRESS_ID}"]`)!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(rpcState.photoDeleteCalls).toHaveLength(1);
    expect(rpcState.photoDeleteCalls[0]?.photoId).toBe(PHOTO_PROGRESS_ID);

    // 4. Open lightbox preview
    await act(async () => {
      container
        .querySelector(`[data-testid="site-log-photo-preview-btn-${PHOTO_BEFORE_ID}"]`)!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="site-log-photo-lightbox"]')).not.toBeNull();

    // 5. Edit log: background prop update while dialog is open must NOT cause untouched fields to overwrite
    await act(async () => {
      container.querySelector('[data-testid="site-log-edit-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="site-log-form-dialog"]')).not.toBeNull();
    // Simulate another user modifying workCompleted, blockers, and portalVisible via background refetch while dialog stays open
    const concurrentlyEditedLog1 = sampleSiteLogItem({
      ...log1,
      workCompleted: 'Updated by teammate B',
      blockers: 'Teammate B blocker',
      portalVisible: false,
      updatedAt: '2026-12-23T12:30:00Z',
    });
    currentItems = [log2, concurrentlyEditedLog1];
    await act(async () => {
      await rpcState.queryClient.invalidateQueries();
      await flushAsync();
    });
    await waitForAct(() => container.textContent.includes('Updated by teammate B'));
    const editTitleInput = container.querySelector('[data-testid="site-log-form-title"]');
    expect(editTitleInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(editTitleInput!, 'Tiêu đề đã sửa bởi người A');
    });
    await act(async () => {
      editTitleInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.updateCalls).toHaveLength(1);
    expect(rpcState.updateCalls[0]?.title).toBe('Tiêu đề đã sửa bởi người A');
    expect(rpcState.updateCalls[0]?.workCompleted).toBeUndefined();
    expect(rpcState.updateCalls[0]?.blockers).toBeUndefined();
    expect(rpcState.updateCalls[0]?.safetyNotes).toBeUndefined();
    expect(rpcState.updateCalls[0]?.portalVisible).toBeUndefined();

    // 6. Delete log confirmation dialog (shows inline error on failure, then succeeds)
    await act(async () => {
      container.querySelector('[data-testid="site-log-delete-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="site-log-delete-dialog"]')).not.toBeNull();
    rpcState.deleteError = { code: 'INTERNAL_SERVER_ERROR', status: 500, message: 'Delete failed' };
    await act(async () => {
      container.querySelector('[data-testid="site-log-delete-confirm-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="site-log-delete-error"]')).not.toBeNull();
    rpcState.deleteError = null;
    await act(async () => {
      container.querySelector('[data-testid="site-log-delete-confirm-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.deleteCalls).toHaveLength(2);

    // 7. Unmount revokes every created object URL
    await act(async () => {
      root.unmount();
      await flushAsync();
    });
    for (const url of createdUrls) {
      expect(revokedUrls).toContain(url);
    }
  });

  it('shows graceful 20-photo cap banner and disables upload form at 20 photos', () => {
    const twentyPhotos = Array.from({ length: PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG }, (_, i) =>
      samplePhotoItem({
        id: `01900000-0000-7000-8000-000000039c${String(i).padStart(2, '0')}`,
        filename: `photo-${i + 1}.jpg`,
        sortOrder: i,
      }),
    );
    const fullLog = sampleSiteLogItem({ photos: twentyPhotos });
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSiteLogsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Biệt thự Thảo Điền"
          projectStatus="active"
          canWrite={true}
          canManage={true}
          initialListData={sampleListResult([fullLog], true)}
          initialDetailData={sampleDetailResult({ siteLog: fullLog })}
        />,
      ),
    );
    expect(html).toContain('data-testid="site-log-photo-cap-banner"');
    expect(html).not.toContain('data-testid="site-log-photo-upload-form"');
  });

  it('toasts upload failure naming the original log when user switches logs mid-upload', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const log1 = sampleSiteLogItem({
      id: LOG_1_ID,
      title: 'Nhật ký tầng 1 ban đầu',
      status: 'draft',
      portalVisible: false,
      photos: [],
    });
    const log2 = sampleSiteLogItem({
      id: LOG_2_ID,
      logDate: '2026-12-24',
      title: 'Nhật ký tầng 2 mới',
      status: 'draft',
      portalVisible: false,
      photos: [],
    });
    const items = [log1, log2];
    rpcState.queryHandler = async (path, input) => {
      if (path === 'projects.siteLogs.list') return sampleListResult(items, true);
      if (path === 'projects.siteLogs.get') {
        const reqId = (input as { siteLogId?: string } | undefined)?.siteLogId;
        const found = items.find((item) => item.id === reqId) ?? items[0]!;
        return sampleDetailResult({ siteLog: found });
      }
      return {};
    };

    let rejectUpload: ((err: Error) => void) | null = null;
    const doApiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && path.includes('/photos')) {
        return new Promise<Response>((_resolve, reject) => {
          rejectUpload = reject;
        });
      }
      return new Response(new Blob(['img'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSiteLogsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Biệt thự Thảo Điền"
            projectStatus="active"
            canWrite={true}
            canManage={true}
            currentUserId={USER_1_ID}
            initialListData={sampleListResult(items, true)}
            initialDetailData={sampleDetailResult({ siteLog: log1 })}
            doApiFetch={doApiFetch}
          />,
        ),
      );
    });

    const fileInput = container.querySelector('[data-testid="site-log-photo-file-input"]');
    expect(fileInput).not.toBeNull();
    await act(async () => {
      (fileInput as unknown as { files: File[] }).files = [
        new File(['png-bytes'], 'site-fail.png', { type: 'image/png' }),
      ];
      fileInput!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    // Submit upload on log1 (stays pending while we switch to log2)
    await act(async () => {
      container.querySelector('[data-testid="site-log-photo-upload-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    await waitForAct(() => rejectUpload !== null);

    // Switch to log2 before upload rejects
    await act(async () => {
      container.querySelector(`[data-testid="site-log-card-${LOG_2_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });

    // Reject log1's in-flight upload
    await act(async () => {
      rejectUpload!(new Error('Network timeout'));
      await flushAsync();
    });

    const errorToast = rpcState.toastCalls.find((call) => call.kind === 'error');
    expect(errorToast).toBeDefined();
    expect(String(errorToast?.message)).toContain('Nhật ký tầng 1 ban đầu');
    expect(String(errorToast?.message)).toContain('Network timeout');
    expect(container.textContent).not.toContain('Network timeout');

    await act(async () => {
      root.unmount();
      await flushAsync();
    });
  });

  it('hides photo delete button for non-managers on photos uploaded by other users and allows retrying failed internal photo previews', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const otherUserId = '01900000-0000-7000-8000-000000039999';
    const ownPhoto = samplePhotoItem({
      id: PHOTO_BEFORE_ID,
      portalVisible: false,
      uploadedBy: USER_1_ID,
    });
    const otherPhoto = samplePhotoItem({
      id: PHOTO_AFTER_ID,
      portalVisible: false,
      uploadedBy: otherUserId,
    });
    const draftLog = sampleSiteLogItem({
      status: 'draft',
      portalVisible: false,
      photos: [ownPhoto, otherPhoto],
    });
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.siteLogs.list') return sampleListResult([draftLog], false);
      if (path === 'projects.siteLogs.get') {
        return sampleDetailResult({ siteLog: draftLog, canEdit: true, canManage: false });
      }
      return {};
    };

    let ownAttempts = 0;
    const doApiFetch = vi.fn(async (path: string) => {
      if (path.includes(PHOTO_BEFORE_ID)) {
        ownAttempts += 1;
        if (ownAttempts === 1) {
          return new Response('', { status: 500 });
        }
      }
      return new Response(new Blob(['img'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSiteLogsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Biệt thự Thảo Điền"
            projectStatus="active"
            canWrite={true}
            canManage={false}
            currentUserId={USER_1_ID}
            initialListData={sampleListResult([draftLog], false)}
            initialDetailData={sampleDetailResult({
              siteLog: draftLog,
              canEdit: true,
              canManage: false,
            })}
            doApiFetch={doApiFetch}
          />,
        ),
      );
    });

    // Own draft photo has delete button; other user's draft photo does NOT
    expect(container.querySelector(`[data-testid="site-log-photo-delete-btn-${PHOTO_BEFORE_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="site-log-photo-delete-btn-${PHOTO_AFTER_ID}"]`)).toBeNull();

    // Failed internal preview exposes retry button and recovers on click
    await waitForAct(
      () => container.querySelector(`[data-testid="site-log-photo-retry-btn-${PHOTO_BEFORE_ID}"]`) !== null,
    );
    await act(async () => {
      container.querySelector(`[data-testid="site-log-photo-retry-btn-${PHOTO_BEFORE_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    await waitForAct(() => ownAttempts >= 2 && container.querySelector(`[data-testid="site-log-photo-retry-btn-${PHOTO_BEFORE_ID}"]`) === null);
    expect(ownAttempts).toBeGreaterThanOrEqual(2);

    await act(async () => {
      root.unmount();
      await flushAsync();
    });
  });
});

describe('Wave 39B Slice 2 (#12337): ProjectPortalSiteLogs & PublicPortalView', () => {
  const domHarness = createScopedDomHarness();
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let origCreateObjectURL: typeof URL.createObjectURL;
  let origRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(() => {
    createdUrls = [];
    revokedUrls = [];
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    let counter = 0;
    URL.createObjectURL = vi.fn(() => {
      counter += 1;
      const url = `blob:portal-site-log-${counter}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
  });

  afterEach(async () => {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    await domHarness.teardownScopedDom();
  });

  it('fetches portal photos via POST with x-portal-token header, renders Before/After compare, never shows internal notes, and revokes object URLs on token change/unmount', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const doFetch = asFetch(async (input, init) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(new Blob(['portal-img'], { type: 'image/jpeg' }), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    });

    // Deliberately attach unexpected internal fields to verify the gallery ignores them strictly
    const logWithInjectedNoise = {
      ...samplePortalSiteLog(),
      blockers: 'SECRET_MUST_NOT_RENDER_BLOCKER',
      safetyNotes: 'SECRET_MUST_NOT_RENDER_SAFETY',
    } as ProjectPortalPublicSiteLog;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalSiteLogs
            siteLogs={[logWithInjectedNoise]}
            token={PORTAL_TOKEN}
            doFetch={doFetch}
          />,
        ),
      );
    });

    // Wait outside initial render act() for async blob loads
    await waitForAct(() => createdUrls.length >= 2);
    expect(fetchCalls).toHaveLength(2);
    for (const call of fetchCalls) {
      expect(call.url).toBe('https://api.ludy.test/api/projects/portal/site-log/photo');
      expect(call.url).not.toContain(PORTAL_TOKEN);
      expect(call.init?.method).toBe('POST');
      expect(call.init?.credentials).toBeUndefined();
      const headers = call.init?.headers as Record<string, string>;
      expect(headers[PORTAL_TOKEN_HEADER]).toBe(PORTAL_TOKEN);
    }

    const text = container.textContent;
    expect(text).toContain('Tiến độ công trường');
    expect(
      container.querySelector(`[data-testid="portal-site-log-compare-${LOG_1_ID}"]`),
    ).not.toBeNull();
    expect(text).not.toContain('SECRET_MUST_NOT_RENDER_BLOCKER');
    expect(text).not.toContain('SECRET_MUST_NOT_RENDER_SAFETY');

    const firstBatchUrls = [...createdUrls];
    // Changing portal token revokes prior object URLs cleanly
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalSiteLogs
            siteLogs={[logWithInjectedNoise]}
            token={PORTAL_TOKEN_ALT}
            doFetch={doFetch}
          />,
        ),
      );
    });
    await waitForAct(() => createdUrls.length >= 4);
    for (const url of firstBatchUrls) {
      expect(revokedUrls).toContain(url);
    }

    // Unmount revokes remaining object URLs
    await act(async () => {
      root.unmount();
      await flushAsync();
    });
    for (const url of createdUrls) {
      expect(revokedUrls).toContain(url);
    }
  });

  it('triggers onOtpRequired cleanly when portal photo fetch returns 401', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const onOtpRequired = vi.fn();

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalSiteLogs
            siteLogs={[samplePortalSiteLog()]}
            token={PORTAL_TOKEN}
            onOtpRequired={onOtpRequired}
            doFetch={asFetch(
              async () =>
                new Response(JSON.stringify({ code: 'PORTAL_OTP_REQUIRED' }), { status: 401 }),
            )}
          />,
        ),
      );
    });

    await waitForAct(() => onOtpRequired.mock.calls.length > 0);
    expect(onOtpRequired).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="portal-site-logs-error"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
      await flushAsync();
    });
  });

  it('scopes a single-photo 404 to that photo without locking the whole portal section in an invalid-link error', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const onInvalidLink = vi.fn();

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalSiteLogs
            siteLogs={[samplePortalSiteLog()]}
            token={PORTAL_TOKEN}
            onInvalidLink={onInvalidLink}
            doFetch={asFetch(
              async () =>
                new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 }),
            )}
          />,
        ),
      );
    });

    await waitForAct(() => onInvalidLink.mock.calls.length > 0);
    expect(onInvalidLink).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="portal-site-logs-error"]')).toBeNull();

    await act(async () => {
      root.unmount();
      await flushAsync();
    });
  });

  it('mounts ProjectPortalSiteLogs inside PublicPortalView when openView.siteLogs is non-empty', () => {
    const view: ProjectPortalPublicViewOpen = {
      requiresEmailOtp: false,
      portalLabel: 'Cổng tiến độ Biệt thự Thảo Điền',
      org: 'Ludy Build Co.',
      brand: null,
      showDueDate: true,
      allowClientFeedback: false,
      expiresAt: '2027-01-23T00:00:00Z',
      tasks: [],
      updates: [],
      feedback: [],
      deliverables: [],
      siteLogs: [samplePortalSiteLog()],
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicPortalView
          token={PORTAL_TOKEN}
          state={{ kind: 'ok', view }}
          onRetry={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-testid="client-portal-site-logs-section"');
    expect(html).toContain('Hoàn thiện chống thấm sân thượng tầng 3');
  });
});

describe('Wave 39B Slice 2 (#12337): i18n parity, view mode & UI invariants', () => {
  it('registers site_logs view mode and all 4 kernel error codes', () => {
    expect(parseProjectViewParam('site_logs')).toBe('site_logs');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_SITE_LOG_DATE_EXISTS');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_SITE_LOG_NOT_FOUND');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_SITE_LOG_PHOTO_LIMIT');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_SITE_LOG_PHOTO_NOT_FOUND');
  });

  it('maintains 100% VI/EN i18n key parity, zero em/en dashes, and zero coworker-chat copy', () => {
    expect(collectKeys(viMessages.projects.siteLogs)).toEqual(collectKeys(en.projects.siteLogs));
    expect(collectKeys(viMessages.projects.portal.public.siteLogs)).toEqual(
      collectKeys(en.projects.portal.public.siteLogs),
    );
    expect(viMessages.nav.projectTabs.siteLogs).toBeTruthy();
    expect(en.nav.projectTabs.siteLogs).toBeTruthy();
    expect(viMessages.projects.detail.viewSiteLogs).toBeTruthy();
    expect(en.projects.detail.viewSiteLogs).toBeTruthy();

    const allCopy = [
      ...collectStrings(viMessages.projects.siteLogs),
      ...collectStrings(en.projects.siteLogs),
      ...collectStrings(viMessages.projects.portal.public.siteLogs),
      ...collectStrings(en.projects.portal.public.siteLogs),
    ];
    for (const text of allCopy) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });

  it('passes closeLabel to every DialogContent and avoids uppercase classes in new components', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const files = [
      resolve(here, '../src/components/projects/project-site-logs-panel.tsx'),
      resolve(here, '../src/components/projects/project-portal-site-logs.tsx'),
    ];
    for (const filePath of files) {
      const src = readFileSync(filePath, 'utf8');
      const dialogOpenings = [...src.matchAll(/<DialogContent\b[\s\S]*?>/g)];
      expect(dialogOpenings.length).toBeGreaterThan(0);
      for (const match of dialogOpenings) {
        expect(match[0]).toContain('closeLabel=');
      }
      expect(src).not.toMatch(/(?<![\w:-])uppercase(?![\w-])/);
      const codeWithoutLineComments = src.replace(/^\s*\/\/.*$/gm, '');
      expect(codeWithoutLineComments).not.toContain("credentials: 'include'");
      expect(codeWithoutLineComments).not.toContain('credentials: "include"');
    }
  });
});
