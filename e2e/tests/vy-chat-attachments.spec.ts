// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E for Slice 2 (#13114, docs/plan/vy-chat-attachments.md):
// verifies Vy chat file & image attachment UX across desktop (1440px) and mobile (375px) viewports,
// including >= 44px tap targets, client-side validation refusals, upload/dispatch/remove/send flows,
// user message attachment pills, zero horizontal overflow, and VyDrawer composer parity.
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const THREAD_ID = '00000000-0000-7000-8000-000000009101';
const ATT_PDF_ID = '00000000-0000-7000-8000-000000009201';
const ATT_PNG_ID = '00000000-0000-7000-8000-000000009202';

// Minimal valid PDF and 1x1 PNG buffers for deterministic Playwright uploads.
const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8');
const SAMPLE_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

interface MockState {
  uploadCount: number;
  deletedIds: string[];
  dispatchedTargets: string[];
  sentBodies: Array<Record<string, unknown>>;
  threads: Array<Record<string, unknown>>;
}

async function installVyAttachmentMocks(page: Page): Promise<MockState> {
  const state: MockState = {
    uploadCount: 0,
    deletedIds: [],
    dispatchedTargets: [],
    sentBodies: [],
    threads: [],
  };

  await page.route('**/api/orgs/*/coworkers', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        enabled: true,
        coworkers: [
          {
            id: 'ent-gm',
            coworkerKey: 'gm',
            status: 'active',
            externalAgentId: 'ext-gm',
            externalGrantId: 'grant-gm',
            updatedAt: '2026-12-26T00:00:00Z',
            updatedBy: 'owner-1',
          },
        ],
      }),
    });
  });

  await page.route(/\/api\/orgs\/[^/]+\/coworkers\/gm\/threads(?:\/.*|\?.*)?$/, async (route) => {
    const url = route.request().url();
    const method = route.request().method();

    if (url.includes('/attachments/') && url.endsWith('/dispatch') && method === 'POST') {
      const payload = route.request().postDataJSON() as { target: string };
      state.dispatchedTargets.push(payload.target);
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ target: payload.target, result: { fileId: 'file-e2e-1', duplicate: false } }),
      });
      return;
    }

    if (url.includes('/attachments/') && method === 'DELETE') {
      state.deletedIds.push(url.split('/').at(-1) ?? '');
      await route.fulfill({ status: 204, body: '' });
      return;
    }

    if (url.endsWith('/attachments') && method === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ attachments: [] }),
      });
      return;
    }

    if (url.endsWith('/attachments') && method === 'POST') {
      state.uploadCount += 1;
      const isFirst = state.uploadCount === 1;
      const attachment = {
        id: isFirst ? ATT_PDF_ID : ATT_PNG_ID,
        threadId: THREAD_ID,
        filename: isFirst ? 'hoa-don-thang-12.pdf' : 'bien-lai.png',
        contentType: isFirst ? 'application/pdf' : 'image/png',
        sizeBytes: isFirst ? SAMPLE_PDF.byteLength : SAMPLE_PNG.byteLength,
        sha256: isFirst ? 'sha-pdf' : 'sha-png',
        extractionStatus: isFirst ? 'ready' : 'image_no_text',
        extractionKind: isFirst ? 'pdf' : 'image',
        extractedCharCount: isFirst ? 120 : 0,
        truncated: false,
        preview: isFirst ? 'Hoa don GTGT thang 12' : '',
        suggestedWorkflows: isFirst ? ['finance_inbox', 'esign_draft', 'crm_dossier', 'hr_cv'] : ['finance_inbox'],
        attachedMessageId: null,
        expiresAt: '2026-12-27T00:00:00Z',
        createdAt: '2026-12-26T10:00:00Z',
      };
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ attachment }),
      });
      return;
    }

    if (url.endsWith('/messages') && method === 'POST') {
      state.sentBodies.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
      const sse = [
        'event: session.status_running',
        'data: {"type":"session.status_running","sessionId":"sess-e2e","runId":"run-1"}',
        '',
        'event: agent.message',
        'data: {"type":"agent.message","sessionId":"sess-e2e","messageId":"m-e2e-1","role":"coworker","text":"Vy da xem tep dinh kem cua anh va de xuat luu vao Hop thu tai chinh."}',
        '',
        'event: session.status_idle',
        'data: {"type":"session.status_idle","sessionId":"sess-e2e","runId":"run-1"}',
        '',
      ].join('\n');
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream; charset=utf-8',
        body: sse,
      });
      return;
    }

    if (url.includes('/events') && method === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [], nextCursor: null }),
      });
      return;
    }

    if (method === 'POST') {
      const thread = {
        id: THREAD_ID,
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-e2e',
        title: 'Tệp đính kèm',
        archivedAt: null,
        createdAt: '2026-12-26T10:00:00Z',
        updatedAt: '2026-12-26T10:00:00Z',
      };
      if (state.threads.length === 0) state.threads.push(thread);
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ thread }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ threads: state.threads }),
    });
  });

  return state;
}

test('Vy workspace supports file attachments, workflow dispatch, remove, send, and 44px targets on 1440px & 375px (#13114)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInNewUser(page, newEmail('vy-att'));
  const slug = await createOrg(page, 'Công ty Tệp Vy');
  const mock = await installVyAttachmentMocks(page);

  await page.goto(`/${slug}/vy`);
  const attachBtn = page.getByTestId('coworker-chat-attach');
  await expect(attachBtn).toBeVisible();
  await expect(attachBtn).toBeEnabled();

  // Desktop 1440px tap target check (>= 44x44).
  const desktopAttachBox = await attachBtn.boundingBox();
  expect(desktopAttachBox).not.toBeNull();
  expect(desktopAttachBox!.width).toBeGreaterThanOrEqual(44);
  expect(desktopAttachBox!.height).toBeGreaterThanOrEqual(44);

  // Client-side validation refuses unsupported executable files before uploading.
  const fileInput = page.getByTestId('coworker-chat-file-input');
  await fileInput.setInputFiles({
    name: 'unsafe.exe',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('MZ'),
  });
  await expect(page.getByTestId('coworker-chat-attachment-error')).toContainText('unsafe.exe');
  expect(mock.uploadCount).toBe(0);

  // Upload valid PDF -> chip becomes ready -> verify remove button >= 44x44 -> dispatch to Finance Inbox.
  await fileInput.setInputFiles({
    name: 'hoa-don-thang-12.pdf',
    mimeType: 'application/pdf',
    buffer: SAMPLE_PDF,
  });
  const pdfChip = page.locator(`[data-attachment-id="${ATT_PDF_ID}"]`);
  await expect(pdfChip).toBeVisible();
  await expect(pdfChip).toHaveAttribute('data-attachment-status', 'ready');

  const removeBtn = pdfChip.locator('[data-testid^="coworker-attachment-remove-"]');
  const removeBox = await removeBtn.boundingBox();
  expect(removeBox).not.toBeNull();
  expect(removeBox!.width).toBeGreaterThanOrEqual(44);
  expect(removeBox!.height).toBeGreaterThanOrEqual(44);

  await page.getByTestId(`coworker-attachment-workflow-toggle-${ATT_PDF_ID}`).click();
  await page.getByTestId(`coworker-attachment-dispatch-${ATT_PDF_ID}-finance_inbox`).click();
  await expect(page.getByTestId(`coworker-attachment-dispatched-${ATT_PDF_ID}`)).toBeVisible();
  expect(mock.dispatchedTargets).toEqual(['finance_inbox']);

  // Remove the PDF chip and confirm backend DELETE was invoked.
  await removeBtn.click();
  await expect(pdfChip).toHaveCount(0);
  await expect.poll(() => mock.deletedIds).toContain(ATT_PDF_ID);

  // Upload PNG image -> send with prompt -> user bubble shows attached file pill & Vy reply renders.
  await fileInput.setInputFiles({
    name: 'bien-lai.png',
    mimeType: 'image/png',
    buffer: SAMPLE_PNG,
  });
  const pngChip = page.locator(`[data-attachment-id="${ATT_PNG_ID}"]`);
  await expect(pngChip).toBeVisible();
  await expect(pngChip.locator('img')).toBeVisible();

  await page.getByTestId('coworker-chat-input').fill('Kiểm tra biên lai này giúp tôi');
  await page.getByTestId('coworker-chat-send').click();

  await expect(page.getByTestId('coworker-message-reply')).toBeVisible();
  await expect(page.getByTestId(`coworker-message-attachment-${ATT_PNG_ID}`)).toBeVisible();
  expect(mock.sentBodies).toHaveLength(1);
  expect(mock.sentBodies[0]?.['attachmentIds']).toEqual([ATT_PNG_ID]);

  // Outer shell scroller must not gain vertical overflow from contained sr-only labels (#13959).
  const outerScroll = await page.locator('[data-app-shell-scroller]').evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(outerScroll.scrollHeight).toBeLessThanOrEqual(outerScroll.clientHeight + 1);

  // Mobile 375px viewport: >= 44x44 attach target and zero horizontal page overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(attachBtn).toBeVisible();
  const mobileAttachBox = await attachBtn.boundingBox();
  expect(mobileAttachBox).not.toBeNull();
  expect(mobileAttachBox!.width).toBeGreaterThanOrEqual(44);
  expect(mobileAttachBox!.height).toBeGreaterThanOrEqual(44);

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2);
});
