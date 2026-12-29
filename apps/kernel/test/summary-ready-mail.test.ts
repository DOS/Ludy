// SPDX-License-Identifier: AGPL-3.0-only
// The "minutes draft ready" / rich post-meeting summary mail (#3730, #13619, Refs #13392 Slice 3, ADR-0049):
// - v1 link-only payloads render a fixed line and the link in both languages, refusing unknown keys or bad paths.
// - v2 rich payloads render structured Summary, Decisions, Action Items, and meeting title inside the body at mail-render time
//   via sealed `queryBriefing`, keeping the subject fixed, escaping HTML, staying <= 96 KB (Gmail clip-safe) with a 44px CTA,
//   degrading gracefully to link-only for an active recorder whose preview disappeared, and failing closed (null) on 42501 or revoked attendee.
import { describe, expect, it, vi } from 'vitest';
import {
  SUMMARY_READY_MAIL_CONTENT_COMMAND,
  extractSummaryMailPreview,
  type SummaryReadyMailContent,
} from '@ludy/kernel-contract';
import { summaryReadyMailTemplate } from '../src/summary-ready-mail.ts';

const ID = '0b7e7c5e-1d3a-4c7e-9d0a-6a1f3f0a9b11';
const RUN_ID = '1c7e7c5e-1d3a-4c7e-9d0a-6a1f3f0a9b22';
const USER_ID = '2d7e7c5e-1d3a-4c7e-9d0a-6a1f3f0a9b33';

const input = (
  payload: Record<string, unknown>,
  subject: string | null = 'Bản nháp biên bản đã sẵn sàng để bạn xem',
  opts: {
    sourceId?: string | null;
    queryBriefing?: <T>(name: string, input: unknown) => Promise<T>;
  } = {},
) => ({
  messageId: ID,
  sourceId: opts.sourceId ?? ID,
  subject,
  payload,
  publicUrl: 'https://ludy.test/',
  inboundAddress: null,
  brand: 'Ludy',
  execute: async () => undefined as never,
  ...(opts.queryBriefing ? { queryBriefing: opts.queryBriefing } : {}),
});

describe('the summary ready mail (#3730, #13619)', () => {
  it('names the link in both languages for v1 payloads and holds nothing else of the meeting', async () => {
    for (const lang of ['vi', 'en'] as const) {
      const out = await summaryReadyMailTemplate.render(input({ lang, org: 'Công ty <A>', path: `/acme/meetings/${ID}` }));
      expect(out?.text).toContain(`https://ludy.test/acme/meetings/${ID}`);
      expect(out?.html).toContain(`href="https://ludy.test/acme/meetings/${ID}"`);
      // The org's name is escaped in the HTML.
      expect(out?.html).toContain('Công ty &lt;A&gt;');
      expect(out?.html).not.toContain('<A>');
    }
  });

  it('refuses merge data with a key it does not use (a title, a summary) or a path that is not a meeting of the app', async () => {
    const base = { lang: 'vi', org: 'Acme', path: `/acme/meetings/${ID}` };
    await expect(summaryReadyMailTemplate.render(input({ ...base, title: 'Họp lương' }))).rejects.toThrow();
    await expect(summaryReadyMailTemplate.render(input({ ...base, summary: 'Quyết định' }))).rejects.toThrow();
    await expect(summaryReadyMailTemplate.render(input({ ...base, path: 'https://evil.test/' }))).rejects.toThrow();
    await expect(summaryReadyMailTemplate.render(input({ ...base, path: `/acme/inbox/${ID}` }))).rejects.toThrow();
    // No subject, no mail.
    expect(await summaryReadyMailTemplate.render(input(base, null))).toBeNull();
  });

  it('renders rich structured Summary, Decisions, Action Items, 44px CTA, and escaped HTML via sealed queryBriefing in both languages', async () => {
    for (const lang of ['vi', 'en'] as const) {
      const spy = vi.fn(async (name: string, arg: unknown): Promise<SummaryReadyMailContent> => {
        expect(name).toBe(SUMMARY_READY_MAIL_CONTENT_COMMAND);
        expect(arg).toEqual({ meetingId: ID, runId: RUN_ID });
        return {
          available: true,
          meetingTitle: 'Họp <script>alert(1)</script> Q4',
          language: lang,
          isRecorder: true,
          summary: 'Thống nhất lịch ra mắt sản phẩm.\n\nƯu tiên xử lý phản hồi khách hàng.',
          decisions: ['Chốt giá gói chuẩn', 'Giữ lịch bàn giao thứ Sáu'],
          actionItems: [{ title: 'Gửi hợp đồng cho khách <B>', who: 'Minh', when: 'Thứ Sáu' }],
        };
      });
      const out = await summaryReadyMailTemplate.render(
        input(
          { lang, org: 'Công ty Acme', path: `/acme/meetings/${ID}`, runId: RUN_ID, recipientUserId: USER_ID },
          'Fixed Subject',
          { queryBriefing: <T>(name: string, arg: unknown) => spy(name, arg) as Promise<T> },
        ),
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(out).not.toBeNull();
      expect(out?.subject).toBe('Fixed Subject');
      expect(out?.html).toContain('Họp &lt;script&gt;alert(1)&lt;/script&gt; Q4');
      expect(out?.html).not.toContain('<script>');
      expect(out?.html).toContain('Chốt giá gói chuẩn');
      expect(out?.html).toContain('Gửi hợp đồng cho khách &lt;B&gt;');
      expect(out?.html).toContain('min-height:44px');
      expect(out?.text).toContain('Thống nhất lịch ra mắt sản phẩm.');
      expect(out?.text).toContain('- Chốt giá gói chuẩn');
      expect(out?.text).toContain('Minh');
      expect(out?.text).toContain(`https://ludy.test/acme/meetings/${ID}`);
      expect(Buffer.byteLength(out?.html ?? '', 'utf8')).toBeLessThanOrEqual(96 * 1024);
    }
  });

  it('keeps oversized previews under 96 KB (Gmail clip-safe) while preserving CTA and footer', async () => {
    const spy = vi.fn(async (): Promise<SummaryReadyMailContent> => ({
      available: true,
      meetingTitle: 'Long Meeting',
      language: 'vi',
      isRecorder: false,
      summary: 'Đoạn tóm tắt dài với ký tự tiếng Việt. '.repeat(200),
      decisions: Array.from({ length: 30 }, (_, i) => `Quyết định số ${i + 1}: ${'chi tiết '.repeat(50)}`),
      actionItems: Array.from({ length: 50 }, (_, i) => ({
        title: `Công việc số ${i + 1}: ${'mô tả '.repeat(45)}`,
        who: 'Nguyễn Văn A',
        when: 'Thứ Sáu tuần này',
      })),
    }));
    const out = await summaryReadyMailTemplate.render(
      input(
        { lang: 'vi', org: 'Acme', path: `/acme/meetings/${ID}`, runId: RUN_ID, recipientUserId: USER_ID },
        'Fixed Subject',
        { queryBriefing: <T>() => spy() as Promise<T> },
      ),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(out).not.toBeNull();
    expect(Buffer.byteLength(out?.html ?? '', 'utf8')).toBeLessThanOrEqual(96 * 1024);
    expect(out?.html).toContain(`https://ludy.test/acme/meetings/${ID}`);
    expect(out?.html).toContain('Cài đặt');
  });

  it('degrades gracefully to link-only for an active recorder when preview is missing, and fails closed for revoked attendees or 42501 errors', async () => {
    const payload = { lang: 'vi', org: 'Acme', path: `/acme/meetings/${ID}`, runId: RUN_ID, recipientUserId: USER_ID };

    const recorderFallback = await summaryReadyMailTemplate.render(
      input(payload, 'Fixed Subject', {
        queryBriefing: async <T>() => ({ available: false, fallbackLinkOnly: true }) as T,
      }),
    );
    expect(recorderFallback).not.toBeNull();
    expect(recorderFallback?.text).toContain(`https://ludy.test/acme/meetings/${ID}`);
    expect(recorderFallback?.text).toContain('Bản nháp biên bản');

    const attendeeRevoked = await summaryReadyMailTemplate.render(
      input(payload, 'Fixed Subject', {
        queryBriefing: async <T>() => ({ available: false, fallbackLinkOnly: false }) as T,
      }),
    );
    expect(attendeeRevoked).toBeNull();

    const denied = await summaryReadyMailTemplate.render(
      input(payload, 'Fixed Subject', {
        queryBriefing: async () => {
          throw new Error('BRIEFING_MEMBER_NOT_ACTIVE');
        },
      }),
    );
    expect(denied).toBeNull();

    // v2 or partial v2 payload without sealed queryBriefing fails closed (never falls open to link-only).
    expect(await summaryReadyMailTemplate.render(input(payload, 'Fixed Subject'))).toBeNull();
    expect(
      await summaryReadyMailTemplate.render(
        input({ lang: 'vi', org: 'Acme', path: `/acme/meetings/${ID}`, runId: RUN_ID }, 'Fixed Subject'),
      ),
    ).toBeNull();
    expect(
      await summaryReadyMailTemplate.render(
        input({ lang: 'vi', org: 'Acme', path: `/acme/meetings/${ID}`, recipientUserId: USER_ID }, 'Fixed Subject'),
      ),
    ).toBeNull();
  });

  it('extractSummaryMailPreview parses both general and sectioned summary JSON bodies safely', () => {
    const general = extractSummaryMailPreview(
      JSON.stringify({
        summary: 'Tóm tắt chính',
        decisions: ['Chốt giá'],
        items: [{ title: 'Gửi hợp đồng', who: 'An', when: 'Mai', seconds: 10 }],
      }),
    );
    expect(general).toEqual({
      summary: 'Tóm tắt chính',
      decisions: ['Chốt giá'],
      actionItems: [{ title: 'Gửi hợp đồng', who: 'An', when: 'Mai' }],
    });

    const sectioned = extractSummaryMailPreview(
      JSON.stringify({
        summary: '',
        sections: [
          { key: 's1', text: 'Phần một' },
          { key: 's2', text: 'Phần hai' },
        ],
        decisions: [],
        items: [],
      }),
    );
    expect(sectioned).toEqual({
      summary: 'Phần một\n\nPhần hai',
      decisions: [],
      actionItems: [],
    });

    expect(extractSummaryMailPreview('not json')).toBeUndefined();
    expect(extractSummaryMailPreview(JSON.stringify({ summary: '', decisions: [], items: [] }))).toBeUndefined();
  });
});
