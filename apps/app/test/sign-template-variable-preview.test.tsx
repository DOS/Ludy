// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, and mounted DOM tests for Wave 41C template variable auto-detection & live preview fill (#12292).
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import { SignTemplateVariablePreviewCard } from '../src/components/sign/SignTemplateVariablePreviewCard.tsx';
import {
  buildSampleVariableValues,
  detectMalformedTemplateTags,
  extractTemplateVariables,
  renderTemplatePreviewText,
  validateTemplateVariableValues,
} from '../src/features/sign/template-variable-preview.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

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

function setControlValue(node: FakeDomNode, value: string): void {
  (node as unknown as { value: string }).value = value;
  const event = {
    type: 'input',
    target: node,
    currentTarget: node,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  node.dispatchEvent(event);
  node.dispatchEvent({ ...event, type: 'change' });
}

function clickControl(node: FakeDomNode): void {
  const event = {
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
  };
  node.dispatchEvent(event);
}

describe('template-variable-preview pure helper (#12292)', () => {
  it('extracts unique placeholders in first-seen order with Vietnamese labels and format hints', () => {
    const vars = extractTemplateVariables(
      [
        'Hợp đồng dịch vụ - {{company_name}} (MST: {{ mst }})',
        'Đại diện {{customer_name}}, CCCD {{cccd}}, SĐT {{phone}}, giá trị {{contract_value}} ngày {{effective_date}}',
      ],
      ['mst', 'custom_clause_ref'],
    );

    expect(vars.map((v) => v.name)).toEqual([
      'company_name',
      'mst',
      'customer_name',
      'cccd',
      'phone',
      'contract_value',
      'effective_date',
      'custom_clause_ref',
    ]);

    const byName = Object.fromEntries(vars.map((v) => [v.name, v]));
    expect(byName.company_name?.labelVi).toBe('Tên công ty');
    expect(byName.company_name?.format).toBe('text');
    expect(byName.company_name?.source).toBe('text');

    expect(byName.mst?.labelVi).toBe('Mã số thuế (MST)');
    expect(byName.mst?.format).toBe('vn_mst');
    expect(byName.mst?.source).toBe('both');

    expect(byName.cccd?.labelVi).toBe('Số CCCD');
    expect(byName.cccd?.format).toBe('vn_cccd');

    expect(byName.phone?.labelVi).toBe('Số điện thoại');
    expect(byName.phone?.format).toBe('vn_phone');

    expect(byName.contract_value?.labelVi).toBe('Giá trị hợp đồng');
    expect(byName.contract_value?.format).toBe('amount');

    expect(byName.effective_date?.labelVi).toBe('Ngày hiệu lực');
    expect(byName.effective_date?.format).toBe('date');

    expect(byName.custom_clause_ref?.source).toBe('merge_list');
    expect(byName.custom_clause_ref?.occurrences).toBe(0);
    expect(byName.custom_clause_ref?.labelEn).toBe('Custom clause ref');
  });

  it('detects unclosed {{ tags, unmatched }} tags, empty {{}}, invalid names, and extra braces', () => {
    const findings = detectMalformedTemplateTags([
      'Kính gửi {{company_name chưa đóng',
      'Dư đóng mst}} và rỗng {{}} và sai tên {{company name}} và dư ngoặc {{{mst}}}',
      'Lồng {{a {{valid_var}} xong',
    ]);

    expect(findings.map((f) => f.kind)).toEqual([
      'unclosed_open',
      'unmatched_close',
      'empty_tag',
      'invalid_name',
      'extra_braces',
      'unclosed_open',
    ]);

    const vars = extractTemplateVariables('Lồng {{a {{valid_var}} xong');
    expect(vars.map((v) => v.name)).toEqual(['valid_var']);
  });

  it('validates Vietnam MST (10/13 digits), CCCD (12 digits), VN phone, email, date, and amount formats', () => {
    const vars = extractTemplateVariables(
      '{{mst}} {{cccd}} {{phone}} {{email}} {{effective_date}} {{contract_value}} {{company_name}}',
    );

    const invalidResult = validateTemplateVariableValues(vars, {
      mst: '01012345',
      cccd: '123456',
      phone: '1234567890',
      email: 'not-an-email',
      effective_date: '31/02/2026',
      contract_value: '-500000',
      company_name: '',
    });

    expect(invalidResult.valid).toBe(false);
    expect(invalidResult.missingRequired).toEqual(['company_name']);
    expect(invalidResult.issuesByVariable.mst?.code).toBe('invalid_vn_mst');
    expect(invalidResult.issuesByVariable.cccd?.code).toBe('invalid_vn_cccd');
    expect(invalidResult.issuesByVariable.phone?.code).toBe('invalid_vn_phone');
    expect(invalidResult.issuesByVariable.email?.code).toBe('invalid_email');
    expect(invalidResult.issuesByVariable.effective_date?.code).toBe('invalid_date');
    expect(invalidResult.issuesByVariable.contract_value?.code).toBe('invalid_amount');
    expect(invalidResult.issuesByVariable.company_name?.code).toBe('required_missing');

    const valid10 = validateTemplateVariableValues(vars, {
      mst: '0101234567',
      cccd: '079095001234',
      phone: '0901234567',
      email: 'hopdong@example.com',
      effective_date: '24/12/2026',
      contract_value: '50.000.000 VND',
      company_name: 'Công ty TNHH Minh Anh',
    });
    expect(valid10.valid).toBe(true);
    expect(valid10.issues).toHaveLength(0);
    expect(valid10.filledCount).toBe(7);

    const valid13AndPlus84 = validateTemplateVariableValues(vars, {
      mst: '0101234567-001',
      cccd: '079095001234',
      phone: '+84 901 234 567',
      email: 'contract@example.com',
      effective_date: '2026-12-24',
      contract_value: '12000000',
      company_name: 'Minh Anh Co., Ltd.',
    });
    expect(valid13AndPlus84.valid).toBe(true);
  });

  it('renders live preview in a single pass without recursive re-expansion and tracks unresolved variables', () => {
    const result = renderTemplatePreviewText(
      'Bên B: {{company_name}}, MST {{mst}}, giá trị {{contract_value}}',
      {
        company_name: 'Công ty {{mst}} Test',
        mst: '0101234567',
      },
    );

    expect(result.renderedText).toBe(
      'Bên B: Công ty {{mst}} Test, MST 0101234567, giá trị {{contract_value}}',
    );
    expect(result.replacedCount).toBe(2);
    expect(result.unresolvedVariables).toEqual(['contract_value']);
  });

  it('builds localized sample values that pass validation cleanly', () => {
    const vars = extractTemplateVariables('{{company_name}} {{mst}} {{cccd}} {{phone}} {{contract_value}}');
    const viSamples = buildSampleVariableValues(vars, 'vi');
    const enSamples = buildSampleVariableValues(vars, 'en');

    expect(validateTemplateVariableValues(vars, viSamples).valid).toBe(true);
    expect(validateTemplateVariableValues(vars, enSamples).valid).toBe(true);
    expect(viSamples.company_name).toContain('Công ty');
    expect(enSamples.company_name).toContain('Co., Ltd.');
  });
});

describe('SignTemplateVariablePreviewCard SSR & mounted DOM (#12292)', () => {
  let activeDom: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (activeDom) {
      await activeDom.teardownScopedDom();
      activeDom = null;
    }
  });

  it('renders bilingual VI and EN card markup with >= 44px tap targets and malformed-tag alerts', () => {
    const viHtml = renderLocale(
      <SignTemplateVariablePreviewCard
        templateId="tpl-1"
        templateTitle="Hợp đồng {{company_name}} - {{mst"
        templateMessage="Giá trị {{contract_value}}"
        defaultExpanded
      />,
      'vi',
    );
    expect(viHtml).toContain('Xem thử điền biến mẫu');
    expect(viHtml).toContain('Thẻ {{ chưa đóng');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('không dùng AI');

    const enHtml = renderLocale(
      <SignTemplateVariablePreviewCard
        templateId="tpl-1"
        templateTitle="Contract for {{company_name}} - {{mst"
        templateMessage="Value {{contract_value}}"
        defaultExpanded
      />,
      'en',
    );
    expect(enHtml).toContain('Preview Variable Fill');
    expect(enHtml).toContain('Unclosed {{ tag');
    expect(enHtml).toContain('min-h-11');
    expect(enHtml).toContain('AI off');
  });

  it('auto-detects variables, fills sample values, validates MST/CCCD/phone live, and updates rendered preview', async () => {
    activeDom = createScopedDomHarness();
    activeDom.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignTemplateVariablePreviewCard
            templateId="tpl-vn-1"
            templateTitle="Hợp đồng {{company_name}}"
            templateMessage="MST: {{mst}} | CCCD: {{cccd}} | SĐT: {{phone}}"
            defaultExpanded
          />
        </IntlProvider>,
      );
    });

    const mstInput = byTestId(container, 'sign-tpl-var-input-mst');
    expect(mstInput).not.toBeNull();

    // Enter invalid MST and confirm inline alert appears.
    await act(async () => {
      setControlValue(mstInput!, '12345');
    });
    const mstError = byTestId(container, 'sign-tpl-var-error-mst');
    expect(mstError?.textContent).toContain('10 chữ số');

    // Click 1-click sample fill and confirm all fields become valid and preview renders substituted text.
    const fillSampleBtn = byTestId(container, 'sign-tpl-var-preview-fill-sample-btn');
    expect(fillSampleBtn).not.toBeNull();
    await act(async () => {
      clickControl(fillSampleBtn!);
    });

    expect(byTestId(container, 'sign-tpl-var-error-mst')).toBeNull();
    const renderedText = byTestId(container, 'sign-tpl-var-preview-rendered-text')?.textContent ?? '';
    expect(renderedText).toContain('Công ty TNHH Minh Anh');
    expect(renderedText).toContain('0101234567');
    expect(renderedText).toContain('079095001234');
    expect(renderedText).toContain('0901234567');
    expect(renderedText).not.toContain('{{company_name}}');

    const statusBadge = byTestId(container, 'sign-tpl-var-preview-status-badge')?.textContent ?? '';
    expect(statusBadge).toContain('Sẵn sàng xuất bản');

    // Paste malformed snippet in the optional tester and verify destructive alert triggers immediately.
    const snippetInput = byTestId(container, 'sign-tpl-var-preview-snippet-input');
    expect(snippetInput).not.toBeNull();
    await act(async () => {
      setControlValue(snippetInput!, 'Điều khoản lỗi {{unclosed_var');
    });
    const malformedAlert = byTestId(container, 'sign-tpl-var-preview-malformed-alert');
    expect(malformedAlert).not.toBeNull();
    expect(malformedAlert?.textContent).toContain('{{unclosed_var');

    // Clear values button resets sample inputs cleanly.
    const clearBtn = byTestId(container, 'sign-tpl-var-preview-clear-btn');
    await act(async () => {
      clickControl(clearBtn!);
    });
    expect(byTestId(container, 'sign-tpl-var-preview-rendered-text')?.textContent).toContain(
      '{{company_name}}',
    );

    await act(async () => {
      root.unmount();
    });
  });

  it('toggles collapsed state cleanly and resets ephemeral values when switching templateId', async () => {
    activeDom = createScopedDomHarness();
    activeDom.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignTemplateVariablePreviewCard
            templateId="tpl-a"
            templateTitle="Template A {{company_name}}"
          />
        </IntlProvider>,
      );
    });

    // Initially collapsed when no malformed tags and defaultExpanded is false.
    expect(byTestId(container, 'sign-tpl-var-preview-fields')).toBeNull();
    const toggleBtn = byTestId(container, 'sign-tpl-var-preview-toggle-btn');
    expect(toggleBtn).not.toBeNull();

    await act(async () => {
      clickControl(toggleBtn!);
    });
    expect(byTestId(container, 'sign-tpl-var-preview-fields')).not.toBeNull();

    await act(async () => {
      clickControl(byTestId(container, 'sign-tpl-var-preview-fill-sample-btn')!);
    });
    expect(byTestId(container, 'sign-tpl-var-preview-rendered-text')?.textContent).toContain(
      'Minh Anh Co., Ltd.',
    );

    // Switch to another templateId: ephemeral sample values reset automatically.
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignTemplateVariablePreviewCard
            templateId="tpl-b"
            templateTitle="Template B {{company_name}}"
          />
        </IntlProvider>,
      );
    });
    expect(byTestId(container, 'sign-tpl-var-preview-rendered-text')?.textContent).toContain(
      '{{company_name}}',
    );

    await act(async () => {
      root.unmount();
    });
  });
});
