// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, and mounted DOM tests for Wave 48C Slice 161:
// Template Quick-Preview & Vietnam SME Variable Checklist Modal (#12781).
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildTemplateQuickPreview,
  classifyVnSmeChecklistCategory,
  mapFieldTypeToPreviewCategory,
} from '../src/features/sign/template-quick-preview.ts';
import type { SignTemplateDetail, SignTemplateSummary } from '../src/lib/sign-api.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'dialog' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', rest, children),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

const { TemplateQuickPreviewModal } = await import(
  '../src/components/sign/template-quick-preview-modal.tsx'
);

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {element}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function clickControl(node: FakeDomNode): void {
  node.dispatchEvent({
    type: 'click',
    target: node,
    currentTarget: node,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    button: 0,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  });
}

function makeSummary(overrides?: Partial<SignTemplateSummary>): SignTemplateSummary {
  return {
    id: 'tpl-sme-1',
    title: 'Hợp đồng dịch vụ SME 2026',
    description: 'Mẫu hợp đồng dịch vụ chuẩn cho doanh nghiệp nhỏ tại Việt Nam.',
    routingMode: 'sequential',
    subject: 'Mời ký hợp đồng {{company_name}}',
    message: 'Vui lòng kiểm tra thông tin trước khi ký.',
    expiresInHours: 168,
    status: 'active',
    inspectStatus: 'passed',
    inspectError: null,
    pageCount: 4,
    documentCount: 1,
    roleCount: 3,
    nonCcRoleCount: 2,
    fieldCount: 8,
    mergeVariables: ['mst', 'dia_chi', 'contract_value'],
    directLink: {
      enabled: true,
      requireEmailOtp: false,
      lastRotatedAt: null,
    },
    version: 3,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    ...overrides,
  };
}

function makeDetail(overrides?: Partial<SignTemplateDetail>): SignTemplateDetail {
  return {
    template: {
      id: 'tpl-sme-1',
      title: 'Hợp đồng dịch vụ SME 2026',
      description: 'Mẫu hợp đồng dịch vụ chuẩn cho doanh nghiệp nhỏ tại Việt Nam.',
      routingMode: 'sequential',
      subject: 'Mời ký hợp đồng {{company_name}}',
      message: 'Vui lòng kiểm tra thông tin trước khi ký.',
      expiresInHours: 168,
      status: 'active',
      inspectStatus: 'passed',
      inspectError: null,
      sourceFileId: 'file-1',
      sourceSha256: 'sha-1',
      mergeVariables: ['mst', 'dia_chi', 'contract_value', 'custom_clause'],
      pageCount: 4,
      pageDimensions: null,
      version: 3,
      archivedAt: null,
      createdBy: 'user-1',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
    },
    roles: [
      {
        id: 'role-2',
        roleKey: 'r2',
        signerRole: 'signer',
        roleLabel: 'Giám đốc Bên A',
        routingOrder: 2,
        deliveryMode: 'email',
        requireEmailOtp: true,
        fixedUserId: 'user-director',
      },
      {
        id: 'role-cc',
        roleKey: 'r3',
        signerRole: 'cc',
        roleLabel: 'Kế toán lưu hồ sơ',
        routingOrder: 3,
        deliveryMode: 'email',
        requireEmailOtp: false,
        fixedUserId: null,
      },
      {
        id: 'role-1',
        roleKey: 'r1',
        signerRole: 'signer',
        roleLabel: 'Đại diện Khách hàng',
        routingOrder: 1,
        deliveryMode: 'link',
        requireEmailOtp: false,
        fixedUserId: null,
      },
    ],
    fields: [
      {
        id: 'f-1',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'signature',
        pageNumber: 4,
        xNorm: 0.1,
        yNorm: 0.7,
        wNorm: 0.25,
        hNorm: 0.08,
        label: 'Chữ ký Bên B',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-2',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'initials',
        pageNumber: 1,
        xNorm: 0.8,
        yNorm: 0.9,
        wNorm: 0.1,
        hNorm: 0.04,
        label: 'Ký nháy trang 1',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-3',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'text',
        fieldKey: 'so_cccd',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        wNorm: 0.3,
        hNorm: 0.04,
        label: 'Số CCCD người đại diện',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-4',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'date',
        pageNumber: 4,
        xNorm: 0.1,
        yNorm: 0.8,
        wNorm: 0.2,
        hNorm: 0.04,
        label: 'Ngày ký',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-5',
        templateRoleId: 'role-2',
        roleKey: 'r2',
        fieldType: 'signature',
        pageNumber: 4,
        xNorm: 0.6,
        yNorm: 0.7,
        wNorm: 0.25,
        hNorm: 0.08,
        label: 'Chữ ký Bên A',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-6',
        templateRoleId: 'role-2',
        roleKey: 'r2',
        fieldType: 'stamp',
        pageNumber: 4,
        xNorm: 0.6,
        yNorm: 0.72,
        wNorm: 0.18,
        hNorm: 0.12,
        label: 'Con dấu công ty',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-7',
        templateRoleId: 'role-2',
        roleKey: 'r2',
        fieldType: 'text',
        pageNumber: 2,
        xNorm: 0.2,
        yNorm: 0.3,
        wNorm: 0.3,
        hNorm: 0.04,
        label: 'Ghi chú nội bộ',
        required: false,
        fontSizePt: null,
      },
      {
        id: 'f-8',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'checkbox',
        pageNumber: 3,
        xNorm: 0.1,
        yNorm: 0.5,
        wNorm: 0.04,
        hNorm: 0.04,
        label: 'Đồng ý điều khoản',
        required: true,
        fontSizePt: null,
      },
    ],
    directLink: {
      id: 'dl-1',
      enabled: true,
      requireEmailOtp: false,
      lastRotatedAt: null,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    },
    ...overrides,
  };
}

describe('template-quick-preview pure analyzer (#12781)', () => {
  it('orders sequential roles by routingOrder, puts CC last, and counts fields per role and type', () => {
    const model = buildTemplateQuickPreview({
      summary: makeSummary(),
      detail: makeDetail(),
    });

    expect(model.hasDetail).toBe(true);
    expect(model.routingMode).toBe('sequential');
    expect(model.sequentialStepCount).toBe(2);
    expect(model.totalRoleCount).toBe(3);
    expect(model.nonCcRoleCount).toBe(2);
    expect(model.ccRoleCount).toBe(1);
    expect(model.canUseTemplate).toBe(true);

    expect(model.roles.map((r) => ({ key: r.roleKey, step: r.stepNumber, fields: r.fieldCount }))).toEqual([
      { key: 'r1', step: 1, fields: 5 },
      { key: 'r2', step: 2, fields: 3 },
      { key: 'r3', step: null, fields: 0 },
    ]);
    expect(model.roles[1]?.isInternalFixed).toBe(true);
    expect(model.roles[1]?.requireEmailOtp).toBe(true);

    expect(model.fieldSummary.totalFields).toBe(8);
    expect(model.fieldSummary.requiredFields).toBe(7);
    expect(model.fieldSummary.optionalFields).toBe(1);
    expect(model.fieldSummary.byCategory).toEqual({
      signature: 2,
      initials: 1,
      stamp: 1,
      date: 1,
      text: 2,
      other: 1,
    });
    expect(model.fieldSummary.breakdown.map((b) => [b.category, b.count])).toEqual([
      ['signature', 2],
      ['initials', 1],
      ['stamp', 1],
      ['date', 1],
      ['text', 2],
      ['other', 1],
    ]);
  });

  it('assigns step 1 to all non-CC roles in parallel mode', () => {
    const summary = makeSummary({ routingMode: 'parallel' });
    const detail = makeDetail();
    detail.template.routingMode = 'parallel';

    const model = buildTemplateQuickPreview({ summary, detail });
    expect(model.routingMode).toBe('parallel');
    expect(model.sequentialStepCount).toBe(1);
    expect(model.roles.map((r) => r.stepNumber)).toEqual([1, 1, null]);
  });

  it('detects Vietnam SME checklist items across mergeVariables, text placeholders, and template fields', () => {
    const model = buildTemplateQuickPreview({
      summary: makeSummary(),
      detail: makeDetail(),
    });

    const categories = model.variableChecklist.map((item) => item.category);
    expect(categories).toContain('vn_mst');
    expect(categories).toContain('vn_address');
    expect(categories).toContain('contract_value');
    expect(categories).toContain('vn_cccd');
    expect(categories).toContain('party_info');
    expect(categories).toContain('custom');

    // All 4 core Vietnam SME categories (MST, CCCD, địa chỉ, giá trị hợp đồng) are detected and placed first.
    expect(model.coreVnSmeDetectedCount).toBe(4);
    expect(model.variableChecklist.slice(0, 4).every((item) => item.isCoreVnSme)).toBe(true);
  });

  it('falls back gracefully to summary metadata when detail is absent or mismatched, and blocks archived templates', () => {
    const summary = makeSummary({ status: 'archived', fieldCount: 6, roleCount: 2, nonCcRoleCount: 2 });
    const mismatchedDetail = makeDetail();
    mismatchedDetail.template.id = 'other-template-id';

    const model = buildTemplateQuickPreview({ summary, detail: mismatchedDetail });
    expect(model.hasDetail).toBe(false);
    expect(model.canUseTemplate).toBe(false);
    expect(model.roles).toEqual([]);
    expect(model.fieldSummary.totalFields).toBe(6);
    expect(model.variableChecklist.map((v) => v.category)).toContain('vn_mst');
  });

  it('classifies Vietnam SME field names and field types accurately, including email_address and deposit_date', () => {
    expect(classifyVnSmeChecklistCategory('ma_so_thue')).toBe('vn_mst');
    expect(classifyVnSmeChecklistCategory('Số CCCD')).toBe('vn_cccd');
    expect(classifyVnSmeChecklistCategory('Địa chỉ trụ sở')).toBe('vn_address');
    expect(classifyVnSmeChecklistCategory('Giá trị hợp đồng')).toBe('contract_value');
    expect(classifyVnSmeChecklistCategory('so_dien_thoai')).toBe('vn_phone');
    expect(classifyVnSmeChecklistCategory('tong_tien_bang_chu')).toBe('custom');
    expect(classifyVnSmeChecklistCategory('email_address', 'email')).toBe('email');
    expect(classifyVnSmeChecklistCategory('Địa chỉ email')).toBe('email');
    expect(classifyVnSmeChecklistCategory('deposit_date', 'date')).toBe('date');
    expect(classifyVnSmeChecklistCategory('deposit_date')).toBe('date');

    expect(mapFieldTypeToPreviewCategory('signature')).toBe('signature');
    expect(mapFieldTypeToPreviewCategory('initials')).toBe('initials');
    expect(mapFieldTypeToPreviewCategory('stamp')).toBe('stamp');
    expect(mapFieldTypeToPreviewCategory('date')).toBe('date');
    expect(mapFieldTypeToPreviewCategory('text')).toBe('text');
    expect(mapFieldTypeToPreviewCategory('pricing_table')).toBe('other');
  });

  it('keeps distinct Party B fields of the same core category and excludes items.* quote-table columns', () => {
    const summary = makeSummary({
      mergeVariables: ['mst', 'items.unit_price', 'items.description'],
    });
    const detail = makeDetail();
    detail.template.mergeVariables = ['mst', 'items.unit_price', 'items.description'];
    detail.fields.push({
      id: 'f-mst-b',
      templateRoleId: 'role-1',
      roleKey: 'r1',
      fieldType: 'text',
      fieldKey: 'mst_ben_b',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.3,
      wNorm: 0.3,
      hNorm: 0.04,
      label: 'MST Bên B',
      required: true,
      fontSizePt: null,
    });

    const model = buildTemplateQuickPreview({ summary, detail });
    const rawKeys = model.variableChecklist.map((v) => v.rawKey);
    expect(rawKeys).toContain('{{mst}}');
    expect(rawKeys).toContain('mst_ben_b');
    expect(rawKeys).not.toContain('{{items.unit_price}}');
    expect(rawKeys).not.toContain('{{items.description}}');
  });
});

describe('TemplateQuickPreviewModal SSR & DOM (#12781)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('renders structured Vietnamese and English previews with roles, field counts, SME checklist, and 44px controls', () => {
    const viHtml = renderLocale(
      <TemplateQuickPreviewModal
        open
        onOpenChange={() => {}}
        template={makeSummary()}
        detail={makeDetail()}
        onUseTemplate={() => {}}
      />,
      'vi',
    );
    expect(viHtml).toContain('Hợp đồng dịch vụ SME 2026');
    expect(viHtml).toContain('Ký theo thứ tự');
    expect(viHtml).toContain('Bước 1');
    expect(viHtml).toContain('Bước 2');
    expect(viHtml).toContain('Đại diện Khách hàng');
    expect(viHtml).toContain('Giám đốc Bên A');
    expect(viHtml).toContain('Chữ ký');
    expect(viHtml).toContain('Ký nháy');
    expect(viHtml).toContain('Con dấu');
    expect(viHtml).toContain('MST');
    expect(viHtml).toContain('CCCD');
    expect(viHtml).toContain('Địa chỉ');
    expect(viHtml).toContain('Giá trị HĐ');
    expect(viHtml).toContain('Dùng mẫu này');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');

    const enHtml = renderLocale(
      <TemplateQuickPreviewModal
        open
        onOpenChange={() => {}}
        template={makeSummary()}
        detail={makeDetail()}
        onUseTemplate={() => {}}
      />,
      'en',
    );
    expect(enHtml).toContain('Sequential signing');
    expect(enHtml).toContain('Step 1');
    expect(enHtml).toContain('Field breakdown by type');
    expect(enHtml).toContain('Vietnam SME variable checklist');
    expect(enHtml).toContain('Use this template');
  });

  it('renders empty checklist, loading state, error retry, and archived disabled CTA cleanly', () => {
    const emptySummary = makeSummary({
      subject: null,
      message: null,
      mergeVariables: [],
      status: 'archived',
    });
    const archivedHtml = renderLocale(
      <TemplateQuickPreviewModal
        open
        onOpenChange={() => {}}
        template={emptySummary}
        detail={null}
        loadingDetail
        detailError="Network timeout"
        onRetryDetail={() => {}}
        onUseTemplate={() => {}}
      />,
      'vi',
    );
    expect(archivedHtml).toContain('sign-tpl-preview-loading');
    expect(archivedHtml).toContain('sign-tpl-preview-error');
    expect(archivedHtml).toContain('sign-tpl-preview-checklist-empty');
    expect(archivedHtml).toContain('Mẫu đã lưu trữ không thể dùng để tạo hồ sơ ký mới.');
    expect(archivedHtml).toContain('disabled=""');
    expect(archivedHtml).toContain('...');

    const failedDetailHtml = renderLocale(
      <TemplateQuickPreviewModal
        open
        onOpenChange={() => {}}
        template={makeSummary({ roleCount: 3, fieldCount: 8 })}
        detail={null}
        loadingDetail={false}
        detailError="Request failed"
        onRetryDetail={() => {}}
        onUseTemplate={() => {}}
      />,
      'vi',
    );
    expect(failedDetailHtml).toContain('sign-tpl-preview-roles-unavailable');
    expect(failedDetailHtml).not.toContain('Mẫu này chưa được cấu hình vai trò người ký.');
    expect(failedDetailHtml).toContain('--');

    const viewerHtml = renderLocale(
      <TemplateQuickPreviewModal
        open
        onOpenChange={() => {}}
        template={makeSummary()}
        detail={makeDetail()}
        canWrite={false}
        onUseTemplate={() => {}}
      />,
      'vi',
    );
    expect(viewerHtml).toContain('Hợp đồng dịch vụ SME 2026');
    expect(viewerHtml).not.toContain('sign-tpl-quick-preview-use-btn');
    expect(viewerHtml).toContain('sign-tpl-quick-preview-close-btn');
  });

  it('triggers onUseTemplate, onOpenChange, and onRetryDetail in mounted DOM', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    (globalThis.document.body as unknown as FakeDomNode).appendChild(container);
    const root = createRoot(container as unknown as Element);

    cleanups.push(async () => {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    });

    const onUseTemplate = vi.fn();
    const onOpenChange = vi.fn();
    const onRetryDetail = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TemplateQuickPreviewModal
            open
            onOpenChange={onOpenChange}
            template={makeSummary()}
            detail={makeDetail()}
            detailError="Temporary error"
            onRetryDetail={onRetryDetail}
            onUseTemplate={onUseTemplate}
          />
        </IntlProvider>,
      );
    });

    const useBtn = byTestId(container, 'sign-tpl-quick-preview-use-btn');
    const closeBtn = byTestId(container, 'sign-tpl-quick-preview-close-btn');
    const retryBtn = byTestId(container, 'sign-tpl-preview-retry-btn');

    expect(useBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();
    expect(retryBtn).not.toBeNull();

    await act(async () => {
      clickControl(useBtn!);
      clickControl(closeBtn!);
      clickControl(retryBtn!);
    });

    expect(onUseTemplate).toHaveBeenCalledWith('tpl-sme-1');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onRetryDetail).toHaveBeenCalledTimes(1);
  });

  it('maintains exact EN/VI i18n key parity, <= 140 chars per leaf, and zero em/en dashes', () => {
    const enRoot = (catalog('en') as { sign: { templates: { quickPreview: Record<string, unknown> } } }).sign.templates
      .quickPreview;
    const viRoot = (catalog('vi') as { sign: { templates: { quickPreview: Record<string, unknown> } } }).sign.templates
      .quickPreview;

    const flatten = (obj: Record<string, unknown>, prefix = ''): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') {
          out[key] = v;
        } else if (v && typeof v === 'object') {
          Object.assign(out, flatten(v as Record<string, unknown>, key));
        }
      }
      return out;
    };

    const enLeaves = flatten(enRoot);
    const viLeaves = flatten(viRoot);

    expect(Object.keys(enLeaves).sort()).toEqual(Object.keys(viLeaves).sort());
    for (const [key, val] of [...Object.entries(enLeaves), ...Object.entries(viLeaves)]) {
      expect(val.length, `${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(val, `${key} contains em/en dash`).not.toMatch(/[—–]/);
    }
  });
});
