// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR DOM tests for Wave 19A Slice 3 (#8703, Refs #8697):
//   - Custom question ASCII slug derivation, deduplication & 6-digit PDPL guard
//   - Custom question builder validation & public custom answer validation
//   - Iframe embed snippet escaping & unsafe URL rejection
//   - PublicIntakeView custom question rendering (all 5 types + aria-required)
//   - ProjectTriageCustomAnswersList safe rendering (https linkified, javascript: never linkified)
//   - PublicPortalView Milestone Progress Overview Strip & per-deliverable Latest Client Verdict badges.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN,
  type ProjectIntakeCustomAnswer,
  type ProjectIntakeCustomQuestion,
} from '@ludy/kernel-contract';

vi.hoisted(() => {
  vi.stubGlobal('window', {
    location: { origin: 'https://app.ludy.test', hash: '' },
    navigator: { clipboard: { writeText: async () => undefined } },
  });
});

import { ProjectTriageCustomAnswersList } from '../src/components/projects/project-triage-custom-answers.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  PROJECT_INTAKE_IFRAME_EMBED_ENABLED,
  buildIntakeIframeEmbedSnippet,
  deriveIntakeCustomQuestionKey,
  validateIntakeCustomAnswers,
  validateIntakeCustomQuestionDrafts,
  type IntakeCustomQuestionDraft,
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

describe('Wave 19A Slice 3: Intake Forms v2 & Client Portal Milestone Progress UI (#8703)', () => {
  it('derives valid ASCII slugs with deduplication and breaks up 6+ consecutive digits', () => {
    const k1 = deriveIntakeCustomQuestionKey('Đường dẫn trang chủ', new Set());
    expect(k1).toBe('duong_dan_trang_chu');
    expect(PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(k1)).toBe(true);

    const k2 = deriveIntakeCustomQuestionKey('Đường dẫn trang chủ', new Set([k1]));
    expect(k2).toBe('duong_dan_trang_chu_2');
    expect(PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(k2)).toBe(true);

    const digitRun = deriveIntakeCustomQuestionKey('Mã số 0123456789 khách hàng', new Set());
    expect(PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(digitRun)).toBe(true);
    expect(/\d{6,}/.test(digitRun)).toBe(false);

    const numericStart = deriveIntakeCustomQuestionKey('2026 KPI mục tiêu', new Set());
    expect(numericStart).toBe('q_2026_kpi_muc_tieu');
    expect(PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(numericStart)).toBe(true);
  });

  it('validates custom question builder drafts and rejects invalid select or duplicate options', () => {
    const emptyLabelDraft: IntakeCustomQuestionDraft = {
      uid: 'q-1',
      key: 'question_1',
      keyLocked: false,
      label: '   ',
      type: 'text',
      required: false,
      placeholder: '',
      options: ['', ''],
    };
    expect(validateIntakeCustomQuestionDrafts([emptyLabelDraft])).toEqual({
      ok: false,
      code: 'labelRequired',
      questionIndex: 0,
    });

    const dupOptionsDraft: IntakeCustomQuestionDraft = {
      uid: 'q-2',
      key: 'loai',
      keyLocked: false,
      label: 'Loại yêu cầu',
      type: 'select',
      required: true,
      placeholder: '',
      options: ['Giao diện', 'Giao diện'],
    };
    expect(validateIntakeCustomQuestionDrafts([dupOptionsDraft])).toEqual({
      ok: false,
      code: 'optionDuplicate',
      questionIndex: 0,
    });

    const validDrafts: IntakeCustomQuestionDraft[] = [
      {
        uid: 'q-3',
        key: 'trang_dich',
        keyLocked: false,
        label: 'Trang đích',
        type: 'url',
        required: true,
        placeholder: 'https://ludy.vn',
        options: ['', ''],
      },
      {
        uid: 'q-4',
        key: 'nhom_hang_muc',
        keyLocked: false,
        label: 'Nhóm hạng mục',
        type: 'select',
        required: false,
        placeholder: '',
        options: ['Thiết kế', 'Nội dung'],
      },
    ];
    const res = validateIntakeCustomQuestionDrafts(validDrafts);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.questions).toHaveLength(2);
      expect(res.questions[0]?.options).toBeUndefined();
      expect(res.questions[1]?.options).toEqual(['Thiết kế', 'Nội dung']);
    }
  });

  it('validates public custom answers against required, URL, ISO date, and select rules', () => {
    const questions: ProjectIntakeCustomQuestion[] = [
      { key: 'page_url', label: 'Trang cần sửa', type: 'url', required: true },
      { key: 'target_date', label: 'Ngày mong muốn', type: 'date', required: false },
      { key: 'category', label: 'Phân loại', type: 'select', required: true, options: ['UI', 'Content'] },
    ];

    const missing = validateIntakeCustomAnswers(questions, {});
    expect(missing).toEqual({
      ok: false,
      errors: { page_url: 'required', category: 'required' },
    });

    const badValues = validateIntakeCustomAnswers(questions, {
      page_url: 'javascript:alert(1)',
      target_date: '2026-02-30',
      category: 'Unknown',
    });
    expect(badValues).toEqual({
      ok: false,
      errors: {
        page_url: 'invalidUrl',
        target_date: 'invalidDate',
        category: 'invalidOption',
      },
    });

    const ok = validateIntakeCustomAnswers(questions, {
      page_url: 'https://ludy.vn/pricing',
      target_date: '2027-06-15',
      category: 'UI',
    });
    expect(ok).toEqual({
      ok: true,
      answers: [
        { key: 'page_url', value: 'https://ludy.vn/pricing' },
        { key: 'target_date', value: '2027-06-15' },
        { key: 'category', value: 'UI' },
      ],
    });
  });

  it('reads custom-answer keys via Object.hasOwn so prototype keys like constructor never leak', () => {
    const questions: ProjectIntakeCustomQuestion[] = [
      { key: 'constructor', label: 'Constructor', type: 'text', required: false },
      { key: 'toString', label: 'ToString', type: 'url', required: false },
      { key: 'valueOf', label: 'ValueOf', type: 'text', required: true },
    ];

    // Unanswered optional prototype keys do not throw TypeError or read Object.prototype methods.
    const missingRequired = validateIntakeCustomAnswers(questions, {});
    expect(missingRequired).toEqual({
      ok: false,
      errors: { valueOf: 'required' },
    });
    if (!missingRequired.ok) {
      expect(Object.hasOwn(missingRequired.errors, 'constructor')).toBe(false);
      expect(Object.hasOwn(missingRequired.errors, 'toString')).toBe(false);
      expect(Object.hasOwn(missingRequired.errors, 'valueOf')).toBe(true);
    }

    // Explicitly answered prototype-named keys still validate and submit normally.
    const answered = validateIntakeCustomAnswers(questions, {
      constructor: 'Ludy Team',
      toString: 'https://ludy.vn/intake',
      valueOf: '100',
    });
    expect(answered).toEqual({
      ok: true,
      answers: [
        { key: 'constructor', value: 'Ludy Team' },
        { key: 'toString', value: 'https://ludy.vn/intake' },
        { key: 'valueOf', value: '100' },
      ],
    });
  });

  it('aligns iframe embed helper with enforced frame-ancestors policy and safely escapes opt-in snippets', () => {
    expect(PROJECT_INTAKE_IFRAME_EMBED_ENABLED).toBe(false);
    expect(
      buildIntakeIframeEmbedSnippet('https://app.ludy.vn/-/intake/abcdef123456', 'Form A'),
    ).toBe('');

    const snippet = buildIntakeIframeEmbedSnippet(
      'https://app.ludy.vn/-/intake/abcdef123456',
      'Form "A" <script>&\'test\'',
      { allowEmbed: true },
    );
    expect(snippet).toBe(
      '<iframe src="https://app.ludy.vn/-/intake/abcdef123456" title="Form &quot;A&quot; &lt;script&gt;&amp;&#39;test&#39;" width="100%" height="640" style="border:0"></iframe>',
    );
    expect(buildIntakeIframeEmbedSnippet('javascript:alert(1)', 'Bad', { allowEmbed: true })).toBe('');
    expect(buildIntakeIframeEmbedSnippet('//evil.example/intake', 'Bad', { allowEmbed: true })).toBe('');
    expect(buildIntakeIframeEmbedSnippet('/\\evil.example/intake', 'Bad', { allowEmbed: true })).toBe('');
    expect(buildIntakeIframeEmbedSnippet('/-/intake/a b', 'Bad', { allowEmbed: true })).toBe('');
  });

  it('renders unanswered prototype-named custom questions cleanly in PublicIntakeView without leaking Object.prototype', () => {
    const state: PublicIntakeState = {
      kind: 'ok',
      view: {
        title: 'Biểu mẫu kiểm tra prototype',
        description: null,
        projectName: 'Security Audit',
        org: 'Ludy',
        allowedFields: {
          description: false,
          priority: false,
          submitterName: false,
          submitterContact: false,
        },
        customQuestions: [
          { key: 'constructor', label: 'Constructor field', type: 'text', required: false },
          { key: 'toString', label: 'ToString field', type: 'text', required: false },
        ],
        expiresAt: null,
      },
    };

    const html = renderWithIntl('en', <PublicIntakeView state={state} token={'d'.repeat(43)} />);
    expect(html).toContain('public-intake-custom-input-constructor');
    expect(html).toContain('public-intake-custom-input-toString');
    expect(html).not.toContain('aria-invalid="true"');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('function Object()');
    expect(html).not.toContain('function toString()');
  });

  it('renders custom questions in order on PublicIntakeView with required markers and typed inputs', () => {
    const state: PublicIntakeState = {
      kind: 'ok',
      view: {
        title: 'Biểu mẫu thiết kế v2',
        description: 'Điền thông tin chi tiết.',
        projectName: 'Website 2027',
        org: 'Studio ABC',
        allowedFields: {
          description: true,
          priority: false,
          submitterName: true,
          submitterContact: false,
        },
        customQuestions: [
          { key: 'brand_name', label: 'Tên thương hiệu', type: 'text', required: true, placeholder: 'Ví dụ: Ludy' },
          { key: 'notes', label: 'Ghi chú thêm', type: 'textarea', required: false },
          { key: 'scope', label: 'Phạm vi', type: 'select', required: true, options: ['Trang chủ', 'Toàn bộ'] },
          { key: 'deadline', label: 'Ngày cần bàn giao', type: 'date', required: false },
          { key: 'ref_url', label: 'Liên kết tham khảo', type: 'url', required: true },
        ],
        expiresAt: null,
      },
    };

    const html = renderWithIntl('vi', <PublicIntakeView state={state} token={'a'.repeat(43)} />);
    expect(html).toContain('public-intake-custom-questions');
    expect(html).toContain('public-intake-custom-input-brand_name');
    expect(html).toContain('public-intake-custom-input-notes');
    expect(html).toContain('public-intake-custom-input-scope');
    expect(html).toContain('public-intake-custom-input-deadline');
    expect(html).toContain('public-intake-custom-input-ref_url');
    expect(html).toContain('aria-required="true"');
    expect(html).toContain('type="date"');
    expect(html).toContain('type="url"');
    expect(html).toContain('Trang chủ');
    expect(html).toContain('Toàn bộ');
  });

  it('renders triage customAnswers cleanly and never linkifies javascript: or data: URLs', () => {
    const answers: ProjectIntakeCustomAnswer[] = [
      { key: 'safe_url', label: 'Trang đích', type: 'url', value: 'https://ludy.vn/demo' },
      { key: 'evil_url', label: 'Liên kết độc hại', type: 'url', value: 'javascript:alert(1)' },
      { key: 'data_url', label: 'Data URL', type: 'url', value: 'data:text/html,<script>alert(1)</script>' },
      { key: 'scope', label: 'Phạm vi', type: 'select', value: 'Sửa giao diện' },
    ];

    const html = renderWithIntl('vi', <ProjectTriageCustomAnswersList answers={answers} />);
    expect(html).toContain('triage-custom-answers');
    expect(html).toContain('<dl');
    expect(html).toContain('href="https://ludy.vn/demo"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('triage-custom-answer-link-safe_url');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="data:');
    expect(html).not.toContain('triage-custom-answer-link-evil_url');
    expect(html).not.toContain('triage-custom-answer-link-data_url');
    expect(html).toContain('Sửa giao diện');
  });

  it('renders Client Portal v2 milestone progress strip, filter chips, and latest verdict badges in VI and EN', () => {
    const ms1 = '00000000-0000-4000-8000-000000000101';
    const ms2 = '00000000-0000-4000-8000-000000000102';
    const t1 = '00000000-0000-4000-8000-000000000201';
    const t2 = '00000000-0000-4000-8000-000000000202';
    const t3 = '00000000-0000-4000-8000-000000000203';

    const portalState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: false,
        org: 'Studio Sáng Tạo',
        brand: null,
        portalLabel: 'Cổng bàn giao 19A',
        expiresAt: '2027-07-01T00:00:00.000Z',
        showDueDate: true,
        allowClientFeedback: true,
        milestones: [
          {
            id: ms1,
            name: 'Giai đoạn 1: Thiết kế',
            status: 'completed',
            targetDate: '2027-06-15',
            totalTasks: 2,
            doneTasks: 2,
            progressPct: 100,
          },
          {
            id: ms2,
            name: 'Giai đoạn 2: Ra mắt',
            status: 'open',
            targetDate: null,
            totalTasks: 2,
            doneTasks: 1,
            progressPct: 50,
          },
        ],
        tasks: [
          {
            id: t1,
            title: 'Trang chủ hoàn chỉnh',
            summary: null,
            status: 'done',
            due: null,
            milestoneId: ms1,
            latestVerdict: 'approved',
          },
          {
            id: t2,
            title: 'Trang thanh toán',
            summary: null,
            status: 'in_review',
            due: null,
            milestoneId: ms2,
            latestVerdict: 'changes_requested',
          },
          {
            id: t3,
            title: 'Hướng dẫn sử dụng',
            summary: null,
            status: 'todo',
            due: null,
            milestoneId: ms2,
            latestVerdict: 'comment',
          },
        ],
        updates: [],
        feedback: [],
      },
    };

    const htmlVi = renderWithIntl('vi', <PublicPortalView state={portalState} token={'b'.repeat(43)} />);
    expect(htmlVi).toContain('client-portal-milestones-section');
    expect(htmlVi).toContain('Tiến độ theo cột mốc');
    expect(htmlVi).toContain('Tất cả cột mốc');
    expect(htmlVi).toContain(`portal-milestone-chip-${ms1}`);
    expect(htmlVi).toContain(`portal-milestone-chip-${ms2}`);
    expect(htmlVi).toContain('role="progressbar"');
    expect(htmlVi).toContain('aria-valuenow="100"');
    expect(htmlVi).toContain('aria-valuenow="50"');
    expect(htmlVi).toContain(`portal-milestone-target-${ms1}`);
    expect(htmlVi).not.toContain(`portal-milestone-target-${ms2}`);
    expect(htmlVi).toContain(`portal-task-verdict-${t1}`);
    expect(htmlVi).toContain('Khách đã duyệt');
    expect(htmlVi).toContain(`portal-task-verdict-${t2}`);
    expect(htmlVi).toContain('Khách yêu cầu chỉnh sửa');
    expect(htmlVi).toContain(`portal-task-verdict-${t3}`);
    expect(htmlVi).toContain('Có nhận xét');

    const htmlEn = renderWithIntl('en', <PublicPortalView state={portalState} token={'b'.repeat(43)} />);
    expect(htmlEn).toContain('Milestone progress');
    expect(htmlEn).toContain('All milestones');
    expect(htmlEn).toContain('Client approved');
    expect(htmlEn).toContain('Changes requested');
    expect(htmlEn).toContain('Has comment');
  });
});
