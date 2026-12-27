// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vietnam SME Industry Minutes Templates catalog, deterministic AI-off recommender,
// contract limit compliance, org template deduplication, and non-destructive notes scaffold insertion (#13007).
import { describe, expect, it } from 'vitest';
import {
  NOTES_BODY_MAX,
  SECTIONS_MAX,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  TEMPLATES_ACTIVE_MAX,
  TEMPLATE_NAME_MAX,
  cleanTemplateText,
  zMinutesTemplateCreate,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
import {
  SME_TEMPLATE_CATEGORIES,
  SME_TEMPLATE_GALLERY_COPY,
  SME_TEMPLATE_IDS,
  appendSmeScaffoldToNotes,
  buildOrgTemplateCreatePayload,
  buildSmeTemplateNoteScaffold,
  canInstallMoreOrgTemplates,
  codePointCount,
  countActiveOrgTemplates,
  filterSmeMinutesTemplates,
  findMatchingActiveOrgTemplate,
  foldVietnameseText,
  getSmeMinutesTemplateById,
  getSmeMinutesTemplates,
  isNotesConflictError,
  isTemplateNameTakenError,
  normalizeOrgTemplateName,
  recommendSmeTemplate,
  type SmeTemplateLocale,
} from '../src/lib/meeting-sme-templates.ts';

const AT = '2026-12-25T00:00:00.000Z';

function makeOrgTemplate(id: string, name: string, archived = false): MinutesTemplateView {
  return {
    id,
    name,
    sections: [{ key: 's1', title: 'Mục 1', hint: '' }],
    archived,
    createdAt: AT,
    updatedAt: AT,
  };
}

describe('Vietnam SME minutes template catalog & contract compliance (#13007)', () => {
  it('ships all 8 required SME templates with exact IDs and baseTemplate mappings in VI and EN', () => {
    const expectedBase = {
      sales_b2b_discovery: 'customer',
      quote_contract_close: 'customer',
      product_demo: 'customer',
      project_progress: 'briefing',
      hiring_interview: 'one_on_one',
      cs_renewal: 'customer',
      weekly_standup: 'briefing',
      supplier_negotiation: 'supplier',
    } as const;

    for (const locale of ['vi', 'en'] as const satisfies readonly SmeTemplateLocale[]) {
      const list = getSmeMinutesTemplates(locale);
      expect(list.map((t) => t.id)).toEqual([...SME_TEMPLATE_IDS]);
      expect(list).toHaveLength(8);

      for (const tpl of list) {
        expect(tpl.baseTemplate).toBe(expectedBase[tpl.id]);
        expect(tpl.name).toBe(cleanTemplateText(tpl.name));
        expect(codePointCount(tpl.name)).toBeGreaterThan(0);
        expect(codePointCount(tpl.name)).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
        expect(tpl.sections.length).toBeGreaterThanOrEqual(1);
        expect(tpl.sections.length).toBeLessThanOrEqual(SECTIONS_MAX);

        const uniqueTitles = new Set<string>();
        for (const section of tpl.sections) {
          expect(section.title).toBe(cleanTemplateText(section.title));
          expect(codePointCount(section.title)).toBeGreaterThan(0);
          expect(codePointCount(section.title)).toBeLessThanOrEqual(SECTION_TITLE_MAX);
          expect(section.hint).toBe(cleanTemplateText(section.hint));
          expect(codePointCount(section.hint)).toBeLessThanOrEqual(SECTION_HINT_MAX);
          uniqueTitles.add(section.title);
        }
        expect(uniqueTitles.size).toBe(tpl.sections.length);

        // Must pass kernel-contract zMinutesTemplateCreate schema strictly.
        const payload = buildOrgTemplateCreatePayload(tpl);
        const parsed = zMinutesTemplateCreate.safeParse(payload);
        expect(parsed.success).toBe(true);
      }
    }
  });

  it('contains zero em dashes and zero non-Vy coworker chatbot wording across VI/EN catalog and UI copy', () => {
    const serialized = JSON.stringify({
      vi: getSmeMinutesTemplates('vi'),
      en: getSmeMinutesTemplates('en'),
      copy: {
        vi: SME_TEMPLATE_GALLERY_COPY.vi,
        en: SME_TEMPLATE_GALLERY_COPY.en,
      },
    });
    expect(serialized).not.toContain('\u2014');
    expect(serialized).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/u);
  });

  it('filters templates cleanly across the 4 categories', () => {
    const viList = getSmeMinutesTemplates('vi');
    expect(SME_TEMPLATE_CATEGORIES).toEqual(['all', 'sales_cs', 'projects_ops', 'hr_internal']);
    expect(filterSmeMinutesTemplates(viList, 'all')).toHaveLength(8);
    expect(filterSmeMinutesTemplates(viList, 'sales_cs')).toHaveLength(4);
    expect(filterSmeMinutesTemplates(viList, 'projects_ops')).toHaveLength(2);
    expect(filterSmeMinutesTemplates(viList, 'hr_internal')).toHaveLength(2);
    expect(SME_TEMPLATE_GALLERY_COPY.vi.categories).toEqual({
      all: 'Tất cả',
      sales_cs: 'Bán hàng & CSKH',
      projects_ops: 'Dự án & Vận hành',
      hr_internal: 'Nhân sự & Nội bộ',
    });
  });
});

describe('Linear-time Vietnamese folding & deterministic Smart Context Recommender (#13007)', () => {
  it('folds Vietnamese diacritics, đ/Đ, punctuation, and bounds pathological long input', () => {
    expect(foldVietnameseText('Đàm phán Nhà Cung Cấp & Thu mua (Q4)')).toBe('dam phan nha cung cap thu mua q4');
    expect(foldVietnameseText('Phỏng vấn Ứng viên \u2014 Thử việc\u200B')).toBe('phong van ung vien thu viec');
    expect(foldVietnameseText(null)).toBe('');

    const huge = `${'Đàm phán '.repeat(2_000)}cuối`;
    const folded = foldVietnameseText(huge);
    expect(folded.length).toBeLessThanOrEqual(2_000);
  });

  it('recommends hiring_interview from HR title or label keywords', () => {
    const fromTitle = recommendSmeTemplate({
      meetingTitle: 'Phỏng vấn ứng viên Kế toán trưởng (thử việc)',
      locale: 'vi',
    });
    expect(fromTitle.templateId).toBe('hiring_interview');
    expect(fromTitle.reasonKind).toBe('hr_keyword');
    expect(fromTitle.reason).toContain('tuyển dụng');

    const fromLabel = recommendSmeTemplate({
      meetingTitle: 'Trao đổi vòng 2',
      labels: [{ label: 'Tuyển dụng Q1' }],
      locale: 'vi',
    });
    expect(fromLabel.templateId).toBe('hiring_interview');
    expect(fromLabel.reasonKind).toBe('hr_keyword');
  });

  it('scores cached deal, project, and party links combined with meeting title and labels', () => {
    const dealOnly = recommendSmeTemplate({
      meetingTitle: 'Trao đổi với Công ty Minh Anh',
      links: [{ kind: 'deal', label: null }],
      locale: 'vi',
    });
    expect(dealOnly.templateId).toBe('sales_b2b_discovery');
    expect(dealOnly.reasonKind).toBe('link_deal');

    const dealAndQuote = recommendSmeTemplate({
      meetingTitle: 'Chốt báo giá và hợp đồng gói năm',
      links: [{ kind: 'deal', label: null }],
      locale: 'vi',
    });
    expect(dealAndQuote.templateId).toBe('quote_contract_close');
    expect(dealAndQuote.reasonKind).toBe('title_and_deal');

    const dealAndDemo = recommendSmeTemplate({
      meetingTitle: 'Demo giải pháp quản trị cho khách hàng',
      links: [{ kind: 'deal', label: null }],
      locale: 'vi',
    });
    expect(dealAndDemo.templateId).toBe('product_demo');
    expect(dealAndDemo.reasonKind).toBe('title_and_deal');

    const projectLink = recommendSmeTemplate({
      meetingTitle: 'Trao đổi tuần 12',
      links: [{ kind: 'project', label: 'Triển khai ERP' }],
      locale: 'vi',
    });
    expect(projectLink.templateId).toBe('project_progress');
    expect(projectLink.reasonKind).toBe('link_project');

    const supplierLabel = recommendSmeTemplate({
      meetingTitle: 'Trao đổi lô hàng tháng 5',
      labels: [{ label: 'Thu mua NCC' }],
      locale: 'vi',
    });
    expect(supplierLabel.templateId).toBe('supplier_negotiation');
    expect(supplierLabel.reasonKind).toBe('label_keyword');

    const renewalWithParty = recommendSmeTemplate({
      meetingTitle: 'CSKH rà soát gia hạn hợp đồng',
      links: [{ kind: 'party', label: 'Công ty Hoa Sen' }],
      locale: 'vi',
    });
    expect(renewalWithParty.templateId).toBe('cs_renewal');
    expect(renewalWithParty.reasonKind).toBe('title_and_party');

    const fallback = recommendSmeTemplate({
      meetingTitle: '',
      links: [],
      labels: [],
      summaryTemplate: 'general',
      locale: 'vi',
    });
    expect(fallback.templateId).toBe('weekly_standup');
    expect(fallback.reasonKind).toBe('default');
  });
});

describe('Org template matching, capacity checks, and non-destructive note scaffold append (#13007)', () => {
  it('matches active org templates by normalized VI/EN name and ignores archived templates', () => {
    const tpl = getSmeMinutesTemplateById('quote_contract_close', 'vi');
    const orgList: MinutesTemplateView[] = [
      makeOrgTemplate('00000000-0000-7000-8000-000000000001', 'Chốt hợp đồng & Báo giá', true),
      makeOrgTemplate('00000000-0000-7000-8000-000000000002', '  chốt   hợp đồng & báo giá  ', false),
    ];

    const matched = findMatchingActiveOrgTemplate(tpl, orgList);
    expect(matched?.id).toBe('00000000-0000-7000-8000-000000000002');
    expect(countActiveOrgTemplates(orgList)).toBe(1);
    expect(canInstallMoreOrgTemplates(TEMPLATES_ACTIVE_MAX - 1)).toBe(true);
    expect(canInstallMoreOrgTemplates(TEMPLATES_ACTIVE_MAX)).toBe(false);
    expect(normalizeOrgTemplateName('  Demo   Sản Phẩm  ')).toBe('demo sản phẩm');

    // Cross-locale deduplication: installed in EN still matches when user views in VI.
    const enInstalled = [makeOrgTemplate('00000000-0000-7000-8000-000000000003', 'Quote & Contract Closing', false)];
    expect(findMatchingActiveOrgTemplate(tpl, enInstalled)?.id).toBe('00000000-0000-7000-8000-000000000003');
  });

  it('builds Markdown ## scaffold, appends non-destructively, deduplicates re-inserts, and enforces NOTES_BODY_MAX', () => {
    const tpl = getSmeMinutesTemplateById('sales_b2b_discovery', 'vi');
    const scaffold = buildSmeTemplateNoteScaffold(tpl);
    expect(scaffold).toContain(`# ${tpl.name}`);
    for (const section of tpl.sections) {
      expect(scaffold).toContain(`## ${section.title}`);
    }

    // Initialize empty notes.
    const init = appendSmeScaffoldToNotes('', scaffold, NOTES_BODY_MAX);
    expect(init.kind).toBe('ok');
    if (init.kind === 'ok') {
      expect(init.mode).toBe('initialized');
      expect(init.nextBody).toBe(scaffold);
    }

    // Append to existing notes without overwriting existing text.
    const existing = 'Ghi chú trước buổi họp: khách hỏi gói 50 nhân sự.';
    const appended = appendSmeScaffoldToNotes(existing, scaffold, NOTES_BODY_MAX);
    expect(appended.kind).toBe('ok');
    if (appended.kind === 'ok') {
      expect(appended.mode).toBe('appended');
      expect(appended.nextBody.startsWith(existing)).toBe(true);
      expect(appended.nextBody).toContain(scaffold);

      // Re-inserting the same scaffold is idempotent.
      const again = appendSmeScaffoldToNotes(appended.nextBody, scaffold, NOTES_BODY_MAX);
      expect(again.kind).toBe('already');
    }

    // Manual notes sharing only `## <Section>` headings (without `# <Template Name>`) are not falsely treated as already inserted.
    const manualWithSameSections = tpl.sections.map((s) => `## ${s.title}\nGhi chú tay`).join('\n\n');
    const appendedOverManual = appendSmeScaffoldToNotes(manualWithSameSections, scaffold, NOTES_BODY_MAX);
    expect(appendedOverManual.kind).toBe('ok');
    if (appendedOverManual.kind === 'ok') {
      expect(appendedOverManual.mode).toBe('appended');
      expect(appendedOverManual.nextBody).toContain(`# ${tpl.name}`);
    }

    // Exceeding NOTES_BODY_MAX returns full without truncating.
    const nearFull = 'a'.repeat(NOTES_BODY_MAX - 10);
    const fullRes = appendSmeScaffoldToNotes(nearFull, scaffold, NOTES_BODY_MAX);
    expect(fullRes.kind).toBe('full');
  });

  it('detects 409 / NOTES_STALE and MINUTES_TEMPLATE_NAME_TAKEN errors cleanly', () => {
    expect(isNotesConflictError({ code: 'NOTES_STALE' })).toBe(true);
    expect(isNotesConflictError({ status: 409 })).toBe(true);
    expect(isNotesConflictError({ cause: { data: { code: 'NOTES_STALE' } } })).toBe(true);
    expect(isNotesConflictError({ code: 'FORBIDDEN', status: 403 })).toBe(false);

    expect(isTemplateNameTakenError({ code: 'MINUTES_TEMPLATE_NAME_TAKEN' })).toBe(true);
    expect(isTemplateNameTakenError({ data: { code: 'MINUTES_TEMPLATE_NAME_TAKEN' } })).toBe(true);
    expect(isTemplateNameTakenError({ code: 'OTHER' })).toBe(false);
  });
});
