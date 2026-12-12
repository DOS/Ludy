// SPDX-License-Identifier: AGPL-3.0-only
// SSR & client helper tests for Wave 17F Client Portal v2 (#8342):
//   - PublicIntakeView (allowlisted fields, VI/EN copy, opaque 404, zero internal chrome)
//   - PublicPortalView v2 (curated deliverables downloads, eSign acceptance button on completed deliverables, embedded request tab)
//   - ProjectTaskAttachmentsPanel portalCurated toggle & badge
//   - POST-only client fetch helpers with no-referrer.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ProjectTaskAttachment } from '@ludy/kernel-contract';

vi.hoisted(() => {
  vi.stubGlobal('window', {
    location: { origin: 'https://app.ludy.test', hash: '' },
    navigator: { clipboard: { writeText: async () => undefined } },
  });
});

import { catalog } from '../src/i18n/runtime.ts';
import { ProjectTaskAttachmentsPanel } from '../src/components/project-task-attachments.tsx';
import {
  downloadProjectPortalDeliverable,
  loadProjectIntakeView,
  submitProjectIntakeForm,
} from '../src/lib/project-portal.ts';
import { PublicPortalView, type PublicPortalState } from '../src/routes/portal.$token.tsx';
import { PublicIntakeView, type PublicIntakeState } from '../src/routes/public-intake.tsx';

afterAll(() => {
  vi.unstubAllGlobals();
});

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactElement): string {
  const queryClient = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 17F Client Portal v2 UI & helpers (#8342)', () => {
  it('renders PublicIntakeView with allowlisted fields only and opaque 404 screen in VI and EN', () => {
    const okState: PublicIntakeState = {
      kind: 'ok',
      view: {
        title: 'Yêu cầu chỉnh sửa Website',
        description: 'Gửi yêu cầu trực tiếp vào hộp phân loại.',
        projectName: 'Website Redesign',
        org: 'Studio Sáng Tạo',
        allowedFields: {
          description: true,
          priority: false,
          submitterName: true,
          submitterContact: false,
        },
        expiresAt: '2027-06-01T00:00:00.000Z',
      },
    };
    const htmlVi = renderWithIntl('vi', <PublicIntakeView state={okState} token={'a'.repeat(43)} />);
    expect(htmlVi).toContain('Yêu cầu chỉnh sửa Website');
    expect(htmlVi).toContain('public-intake-description-input');
    expect(htmlVi).toContain('public-intake-name-input');
    expect(htmlVi).not.toContain('public-intake-priority-select');
    expect(htmlVi).not.toContain('public-intake-contact-input');
    expect(htmlVi).not.toContain('/o/');

    const invalidHtmlEn = renderWithIntl('en', <PublicIntakeView state={{ kind: 'invalid' }} />);
    expect(invalidHtmlEn).toContain('public-intake-invalid');
    expect(invalidHtmlEn).toContain('invalid, revoked, or has expired');
  });

  it('renders Client Portal v2 curated deliverables, eSign acceptance link on completed deliverables, and request tab', () => {
    const portalState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: false,
        org: 'Studio Sáng Tạo',
        brand: null,
        portalLabel: 'Bàn giao Q4',
        expiresAt: '2027-06-01T00:00:00.000Z',
        showDueDate: true,
        allowClientFeedback: false,
        tasks: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            title: 'Trang chủ bản cuối',
            summary: 'Đã hoàn tất kiểm thử.',
            status: 'done',
            due: null,
          },
        ],
        updates: [],
        feedback: [],
        deliverables: [
          {
            id: '00000000-0000-4000-8000-000000000011',
            portalTaskId: '00000000-0000-4000-8000-000000000001',
            taskTitle: 'Trang chủ bản cuối',
            filename: 'ban-giao-v1.pdf',
            contentType: 'application/pdf',
            sizeBytes: 2048,
          },
        ],
        intakeForm: {
          title: 'Gửi yêu cầu bổ sung',
          description: null,
          allowedFields: {
            description: true,
            priority: true,
            submitterName: true,
            submitterContact: true,
          },
        },
        esignAcceptance: {
          url: '/-/sign/verify#code=LUDY-CERT-001',
          title: 'Biên bản nghiệm thu đợt 1',
          kind: 'verify',
        },
      },
    };
    const html = renderWithIntl('vi', <PublicPortalView state={portalState} token={'b'.repeat(43)} />);
    expect(html).toContain('client-portal-deliverables-section');
    expect(html).toContain('ban-giao-v1.pdf');
    expect(html).toContain('client-portal-esign-link');
    expect(html).toContain('/-/sign/verify#code=LUDY-CERT-001');
    expect(html).toContain('client-portal-tab-request');
  });

  it('renders ProjectTaskAttachmentsPanel portal curated toggle and shared badge', () => {
    const attachments: ProjectTaskAttachment[] = [
      {
        id: '00000000-0000-4000-8000-000000000021',
        projectId: '00000000-0000-4000-8000-000000000001',
        projectTaskId: '00000000-0000-4000-8000-000000000002',
        taskId: '00000000-0000-4000-8000-000000000003',
        uploadedBy: null,
        filename: 'deliverable.pdf',
        contentType: 'application/pdf',
        sizeBytes: 4096,
        sha256: 'a'.repeat(64),
        portalCurated: true,
        createdAt: '2026-12-12T00:00:00.000Z',
      },
    ];
    const html = renderWithIntl(
      'vi',
      <ProjectTaskAttachmentsPanel
        attachments={attachments}
        canWrite
        onUploadFiles={() => undefined}
        onDownload={() => undefined}
        onTogglePortalCurated={() => undefined}
        onDelete={() => undefined}
      />,
    );
    expect(html).toContain('project-attachment-portal-badge-00000000-0000-4000-8000-000000000021');
    expect(html).toContain('project-attachment-portal-toggle-00000000-0000-4000-8000-000000000021');
  });

  it('uses POST-only JSON bodies with no-referrer for intake and deliverable download helpers', async () => {
    const token = 'c'.repeat(43);
    const attId = '00000000-0000-4000-8000-000000000031';
    const seen: Array<{ url: string; method?: string | undefined; referrerPolicy?: string | undefined }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        method: init?.method,
        referrerPolicy: init?.referrerPolicy,
      });
      if (String(input).endsWith('/api/projects/intake/view')) {
        return new Response(
          JSON.stringify({
            title: 'Intake',
            description: null,
            projectName: 'Proj',
            org: 'Org',
            allowedFields: { description: true, priority: true, submitterName: true, submitterContact: true },
            expiresAt: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (String(input).endsWith('/api/projects/intake/submit')) {
        return new Response(
          JSON.stringify({ submitted: true, submittedAt: '2026-12-12T00:00:00.000Z' }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
      });
    };

    const view = await loadProjectIntakeView(token, mockFetch);
    expect(view.kind).toBe('ok');
    const submitted = await submitProjectIntakeForm({ token, title: 'Fix header' }, mockFetch);
    expect(submitted.kind).toBe('ok');
    const dl = await downloadProjectPortalDeliverable(token, attId, mockFetch);
    expect(dl.kind).toBe('ok');

    expect(seen).toHaveLength(3);
    for (const call of seen) {
      expect(call.method).toBe('POST');
      expect(call.referrerPolicy).toBe('no-referrer');
      expect(call.url).not.toContain(token);
    }
  });
});
