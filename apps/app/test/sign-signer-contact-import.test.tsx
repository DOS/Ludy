// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, i18n parity, and mounted DOM tests for Wave 50A Slice 169:
// Signer Contact Book CSV/TSV Import & Vietnam MST Bulk Validator (#12859).
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildImportedSignerContacts,
  clearAllSignerContactBooks,
  detectImportDelimiter,
  executeScopedSignerContactImport,
  loadSavedSignerContacts,
  neutralizeContactText,
  parseAndValidateSignerContacts,
  saveImportedSignerContacts,
  shouldAbortContactImportSession,
  signerContactBookStorageKey,
  type ImportedSignerContact,
} from '../src/features/sign/signer-contact-import.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

function makeValidMst(prefix9: string): string {
  return `${prefix9}${String(enterpriseCheckDigit(prefix9))}`;
}

// Compute checksum-valid synthetic MSTs dynamically so no literal checksum-valid MSTs appear in test fixtures.
const VALID_MST = makeValidMst('012345678');
const VALID_MST_NO_ZERO = VALID_MST.slice(1);
const VALID_BRANCH_001 = `${VALID_MST}-001`;
const VALID_BRANCH_001_COMPACT = `${VALID_MST}001`;
const VALID_BRANCH_001_NO_ZERO = `${VALID_MST_NO_ZERO}001`;
const VALID_BRANCH_002 = `${VALID_MST}-002`;
const VALID_BRANCH_005 = `${VALID_MST}-005`;
const INVALID_BRANCH_000 = `${VALID_MST}-000`;
const VALID_HCMC_MST = makeValidMst('031234567');
const VALID_HCMC_MST_NO_ZERO = VALID_HCMC_MST.slice(1);
const MOBILE_PASSING_CHECKSUM = makeValidMst('090123456');

vi.mock('../src/lib/sign-api.ts', () => ({
  readVerifiedSession: vi.fn(async () => ({ token: 'tok', sessionId: 'sess-default' })),
  subscribeSignAuthStateChange: vi.fn(() => () => {}),
}));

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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
const { SignerContactImportModal } = await import(
  '../src/components/sign/signer-contact-import-modal.tsx'
);
await bootstrapDom.teardownScopedDom();

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode | null, nextValue: string): void {
  expect(node).not.toBeNull();
  if (node!.tagName === 'INPUT' && node!.type === '') {
    node!.type = 'text';
  }
  valueSetter.call(node!, nextValue);
  node!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({
    type: 'click',
    button: 0,
    bubbles: true,
    cancelable: true,
    cancelBubble: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  });
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {element}
    </IntlProvider>,
  );
}

function collectLeafEntries(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  const entries: Array<[string, string]> = [];
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${key}` : key;
    entries.push(...collectLeafEntries(val, next));
  }
  return entries;
}

describe('signer-contact-import pure parser & Vietnam MST bulk validator', () => {
  it('auto-detects TSV from Excel/Google Sheets paste with Vietnamese headers and normalizes 10/13-digit MST', () => {
    const tsv = [
      'Họ và tên\tEmail\tSố điện thoại\tChức vụ\tCông ty\tMã số thuế',
      `Nguyễn Văn An\tan@example.com\t0901234567\tGiám đốc\tCông ty ABC\t${VALID_MST}`,
      `Trần Thị Bình\tbinh@example.com\t+84 912 345 678\tKế toán trưởng\tChi nhánh Hà Nội\t${VALID_BRANCH_001_COMPACT}`,
    ].join('\n');

    expect(detectImportDelimiter(tsv)).toBe('\t');
    const result = parseAndValidateSignerContacts(tsv);

    expect(result.delimiter).toBe('\t');
    expect(result.hasHeaderRow).toBe(true);
    expect(result.totalRows).toBe(2);
    expect(result.validCount).toBe(2);
    expect(result.duplicateCount).toBe(0);
    expect(result.errorCount).toBe(0);

    expect(result.rows[0]).toMatchObject({
      rowIndex: 1,
      name: 'Nguyễn Văn An',
      email: 'an@example.com',
      phone: '0901234567',
      role: 'Giám đốc',
      company: 'Công ty ABC',
      mst: VALID_MST,
      mstKind: 'enterprise',
      status: 'valid',
    });

    expect(result.rows[1]).toMatchObject({
      rowIndex: 2,
      name: 'Trần Thị Bình',
      email: 'binh@example.com',
      phone: '+84 912 345 678',
      mst: VALID_BRANCH_001,
      mstKind: 'branch',
      status: 'valid',
    });
  });

  it('handles quoted CSV cells, BOM, semicolon delimiter, and headerless spreadsheet paste', () => {
    const csv = [
      '\uFEFF"Full Name";"Email";"Phone";"Company";"Tax Code"',
      `"Le, Minh ""CEO""";"minh@example.com";"0900000001";"Minh; Co., Ltd";"${VALID_BRANCH_002}"`,
    ].join('\r\n');

    const parsedCsv = parseAndValidateSignerContacts(csv);
    expect(parsedCsv.delimiter).toBe(';');
    expect(parsedCsv.validCount).toBe(1);
    expect(parsedCsv.rows[0]?.name).toBe('Le, Minh "CEO"');
    expect(parsedCsv.rows[0]?.company).toBe('Minh; Co., Ltd');
    expect(parsedCsv.rows[0]?.mst).toBe(VALID_BRANCH_002);

    const headerless = [
      `Pham Van Cuong\tcuong@example.com\t0909111222\t${VALID_MST}`,
      `Do Thi Dung\tdung@example.com\t0909333444\t${VALID_BRANCH_005}`,
    ].join('\n');

    const parsedHeaderless = parseAndValidateSignerContacts(headerless);
    expect(parsedHeaderless.hasHeaderRow).toBe(false);
    expect(parsedHeaderless.validCount).toBe(2);
    expect(parsedHeaderless.rows[0]?.name).toBe('Pham Van Cuong');
    expect(parsedHeaderless.rows[0]?.email).toBe('cuong@example.com');
    expect(parsedHeaderless.rows[0]?.mst).toBe(VALID_MST);
    expect(parsedHeaderless.rows[1]?.mst).toBe(VALID_BRANCH_005);

    // Headerless phone-only row with company name containing "Công ty" must not be misread as a header
    const headerlessPhoneOnly = [
      'Nguyễn Văn A\t+84901234567\tGiám đốc\tCông ty ABC',
      'Trần Thị B\t0901234568\tKế toán\tCông ty XYZ',
    ].join('\n');
    const parsedPhoneOnly = parseAndValidateSignerContacts(headerlessPhoneOnly);
    expect(parsedPhoneOnly.hasHeaderRow).toBe(false);
    expect(parsedPhoneOnly.validCount).toBe(2);
    expect(parsedPhoneOnly.rows[0]?.name).toBe('Nguyễn Văn A');
    expect(parsedPhoneOnly.rows[0]?.phone).toBe('+84901234567');

    // Headerless provincial 03/09 MSTs with phone column in both column orders
    const hcmcWithPhone = `Cong Ty HCMC\thcmc@example.com\t0901234567\t${VALID_HCMC_MST}`;
    const parsedHcmcWithPhone = parseAndValidateSignerContacts(hcmcWithPhone);
    expect(parsedHcmcWithPhone.validCount).toBe(1);
    expect(parsedHcmcWithPhone.rows[0]?.phone).toBe('0901234567');
    expect(parsedHcmcWithPhone.rows[0]?.mst).toBe(VALID_HCMC_MST);

    const hcmcBeforePhone = `Cong Ty HCMC\thcmc@example.com\t${VALID_HCMC_MST}\t0901234567`;
    const parsedHcmcBeforePhone = parseAndValidateSignerContacts(hcmcBeforePhone);
    expect(parsedHcmcBeforePhone.rows[0]?.phone).toBe('0901234567');
    expect(parsedHcmcBeforePhone.rows[0]?.mst).toBe(VALID_HCMC_MST);

    // Both columns pass mod-11 checksum: leftmost -> phone, rightmost -> MST
    const mobilePassesChecksumWithMst = `Cong Ty A\ta@example.com\t${MOBILE_PASSING_CHECKSUM}\t${VALID_HCMC_MST}`;
    const parsedSwapped = parseAndValidateSignerContacts(mobilePassesChecksumWithMst);
    expect(parsedSwapped.rows[0]?.phone).toBe(MOBILE_PASSING_CHECKSUM);
    expect(parsedSwapped.rows[0]?.mst).toBe(VALID_HCMC_MST);

    // Single ambiguous 10-digit 0[35789] column defaults to phone
    const mobilePassesChecksumOnly = `Cong Ty A\ta@example.com\t${MOBILE_PASSING_CHECKSUM}`;
    const parsedMobileOnly = parseAndValidateSignerContacts(mobilePassesChecksumOnly);
    expect(parsedMobileOnly.rows[0]?.phone).toBe(MOBILE_PASSING_CHECKSUM);
    expect(parsedMobileOnly.rows[0]?.mst).toBe('');

    // Majority-valid (>= 2) 03 MST column with 1 checksum typo maps to MST with warning
    const hcmcWithOneTypo = [
      `Cong Ty 1\tc1@example.com\t${VALID_HCMC_MST}`,
      `Cong Ty 2\tc2@example.com\t${VALID_HCMC_MST}`,
      'Cong Ty 3\tc3@example.com\t0312345679',
    ].join('\n');
    const parsedHcmcTypo = parseAndValidateSignerContacts(hcmcWithOneTypo);
    expect(parsedHcmcTypo.columnMapping.mst).toBe(2);
    expect(parsedHcmcTypo.rows[2]?.warnings.map((w) => w.code)).toContain('mst_checksum_warning');

    // Leading row-number (STT) column is excluded from name assignment
    const withStt = '1\tNguyễn Văn A\ta@example.com\n2\tTrần Thị B\tb@example.com';
    const parsedStt = parseAndValidateSignerContacts(withStt);
    expect(parsedStt.rows[0]?.name).toBe('Nguyễn Văn A');
    expect(parsedStt.rows[1]?.name).toBe('Trần Thị B');

    // 12-digit CCCD is never misclassified as phone in either column order
    const cccdThenPhone = 'Nguyen A\ta@example.com\t012345678901\t0901234567';
    const parsedCccdThenPhone = parseAndValidateSignerContacts(cccdThenPhone);
    expect(parsedCccdThenPhone.rows[0]?.phone).toBe('0901234567');
    expect(parsedCccdThenPhone.rows[0]?.role).toBe('');

    const phoneThenCccd = 'Nguyen A\ta@example.com\t0901234567\t012345678901';
    const parsedPhoneThenCccd = parseAndValidateSignerContacts(phoneThenCccd);
    expect(parsedPhoneThenCccd.rows[0]?.phone).toBe('0901234567');
    expect(parsedPhoneThenCccd.rows[0]?.role).toBe('');

    // "Mã số doanh nghiệp" maps to mst rather than company
    const msdnCsv = `Họ tên,Email,Mã số doanh nghiệp\nNguyen A,a@example.com,${VALID_MST}`;
    const parsedMsdn = parseAndValidateSignerContacts(msdnCsv);
    expect(parsedMsdn.rows[0]?.mst).toBe(VALID_MST);
    expect(parsedMsdn.rows[0]?.company).toBe('');

    // Headerless 9-digit Excel phone (stripped leading zero) works with and without email
    const excelPhoneWithEmail = 'Nguyen A\ta@example.com\t901234567';
    expect(parseAndValidateSignerContacts(excelPhoneWithEmail).rows[0]?.phone).toBe('0901234567');
    const excelPhoneOnly = 'Nguyen A\t901234567';
    expect(parseAndValidateSignerContacts(excelPhoneOnly).rows[0]?.phone).toBe('0901234567');

    // Headerless text phone + 9-digit stripped HCMC MST (and both stripped in both orders)
    const phoneAndStrippedMst = `Cong Ty A\ta@example.com\t0901234567\t${VALID_HCMC_MST_NO_ZERO}`;
    const parsedPhoneAndStrippedMst = parseAndValidateSignerContacts(phoneAndStrippedMst);
    expect(parsedPhoneAndStrippedMst.rows[0]?.phone).toBe('0901234567');
    expect(parsedPhoneAndStrippedMst.rows[0]?.mst).toBe(VALID_HCMC_MST);

    const bothStrippedPhoneFirst = `Cong Ty A\ta@example.com\t901234567\t${VALID_HCMC_MST_NO_ZERO}`;
    const parsedBothPhoneFirst = parseAndValidateSignerContacts(bothStrippedPhoneFirst);
    expect(parsedBothPhoneFirst.rows[0]?.phone).toBe('0901234567');
    expect(parsedBothPhoneFirst.rows[0]?.mst).toBe(VALID_HCMC_MST);

    const bothStrippedMstFirst = `Cong Ty A\ta@example.com\t${VALID_HCMC_MST_NO_ZERO}\t901234567`;
    const parsedBothMstFirst = parseAndValidateSignerContacts(bothStrippedMstFirst);
    expect(parsedBothMstFirst.rows[0]?.phone).toBe('0901234567');
    expect(parsedBothMstFirst.rows[0]?.mst).toBe(VALID_HCMC_MST);

    // Blank leading column is excluded from name assignment
    const blankLeadingCol = '\tNguyen A\ta@example.com';
    expect(parseAndValidateSignerContacts(blankLeadingCol).rows[0]?.name).toBe('Nguyen A');

    // Mixed mobile + 1900 hotline column stays mapped to phone (with and without an 03 MST column)
    const hotlineNoMst = 'Cong Ty A\ta@example.com\t0901234567\nCong Ty B\tb@example.com\t1900545415';
    const parsedHotlineNoMst = parseAndValidateSignerContacts(hotlineNoMst);
    expect(parsedHotlineNoMst.columnMapping.phone).toBe(2);
    expect(parsedHotlineNoMst.columnMapping.mst).toBeNull();

    const hotlineWithMst = `Cong Ty A\ta@example.com\t0901234567\t${VALID_HCMC_MST}\nCong Ty B\tb@example.com\t1900545415\t${VALID_HCMC_MST}`;
    const parsedHotlineWithMst = parseAndValidateSignerContacts(hotlineWithMst);
    expect(parsedHotlineWithMst.columnMapping.phone).toBe(2);
    expect(parsedHotlineWithMst.columnMapping.mst).toBe(3);

    // Non-mobile 01xxxxxxxx MST with checksum typo still maps to MST (not phone) in both column orders
    const typoMstBeforePhone = 'Cong Ty A\ta@example.com\t0123456789\t0901234567';
    const parsedTypoBefore = parseAndValidateSignerContacts(typoMstBeforePhone);
    expect(parsedTypoBefore.rows[0]?.mst).toBe('0123456789');
    expect(parsedTypoBefore.rows[0]?.phone).toBe('0901234567');
    expect(parsedTypoBefore.rows[0]?.warnings.map((w) => w.code)).toContain('mst_checksum_warning');

    const phoneBeforeTypoMst = `Cong Ty A\ta@example.com\t0901234567\t${VALID_MST}\nCong Ty B\tb@example.com\t0901234568\t0123456789`;
    const parsedPhoneBeforeTypo = parseAndValidateSignerContacts(phoneBeforeTypoMst);
    expect(parsedPhoneBeforeTypo.columnMapping.phone).toBe(2);
    expect(parsedPhoneBeforeTypo.columnMapping.mst).toBe(3);
    expect(parsedPhoneBeforeTypo.rows[1]?.warnings.map((w) => w.code)).toContain('mst_checksum_warning');

    // CR-only (Excel Macintosh CSV) line endings and 12-digit Excel-stripped branch MST
    const crOnlyCsv = `Name,Email,MST\rCong Ty A,a@example.com,${VALID_BRANCH_001_NO_ZERO}\rCong Ty B,b@example.com,${VALID_MST}`;
    const parsedCrOnly = parseAndValidateSignerContacts(crOnlyCsv);
    expect(parsedCrOnly.totalRows).toBe(2);
    expect(parsedCrOnly.rows[0]?.mst).toBe(VALID_BRANCH_001);

    // 9-digit Excel MST with valid mod-11 checksum restores leading zero; angle-bracket emails extract cleanly
    const excelMstAndAngleEmail = `Tên khách hàng,Mailing Address,Email,MST\nNguyen A,123 Le Loi,An <a@example.com>,${VALID_MST_NO_ZERO}`;
    const parsedExcelMst = parseAndValidateSignerContacts(excelMstAndAngleEmail);
    expect(parsedExcelMst.validCount).toBe(1);
    expect(parsedExcelMst.rows[0]?.email).toBe('a@example.com');
    expect(parsedExcelMst.rows[0]?.mst).toBe(VALID_MST);

    // "Số ĐT" Vietnamese header alias maps to phone
    const soDtCsv = 'Họ tên,Email,Số ĐT\nNguyen A,a@example.com,0901234567';
    const parsedSoDt = parseAndValidateSignerContacts(soDtCsv);
    expect(parsedSoDt.rows[0]?.phone).toBe('0901234567');
  });

  it('flags invalid MSTs (12-digit CCCD, 000 branch suffix, invalid chars/length) and warns on checksum mismatch', () => {
    const csv = [
      'Name,Email,MST',
      'Enterprise Checksum Warn,warn@example.com,0123456789',
      'Individual CCCD,cccd@example.com,012345678901',
      `Zero Branch,branch0@example.com,${INVALID_BRANCH_000}`,
      'Bad Chars,chars@example.com,01234ABC87',
      'Too Short,short@example.com,12345',
    ].join('\n');

    const result = parseAndValidateSignerContacts(csv);
    expect(result.totalRows).toBe(5);
    expect(result.validCount).toBe(1);
    expect(result.errorCount).toBe(4);
    expect(result.warningCount).toBe(1);

    expect(result.rows[0]?.status).toBe('valid');
    expect(result.rows[0]?.mstChecksumValid).toBe(false);
    expect(result.rows[0]?.warnings.map((w) => w.code)).toContain('mst_checksum_warning');

    expect(result.rows[1]?.errors[0]).toMatchObject({
      code: 'invalid_mst',
      mstErrorCode: 'individual_not_allowed',
    });
    expect(result.rows[2]?.errors[0]).toMatchObject({
      code: 'invalid_mst',
      mstErrorCode: 'invalid_branch_suffix',
    });
    expect(result.rows[3]?.errors[0]).toMatchObject({
      code: 'invalid_mst',
      mstErrorCode: 'invalid_characters',
    });
    expect(result.rows[4]?.errors[0]).toMatchObject({
      code: 'invalid_mst',
      mstErrorCode: 'invalid_length',
    });
  });

  it('detects duplicate emails within batch (with valid-row winner) and against existing org contacts', () => {
    const csv = [
      'Name,Email,Phone,MST',
      'Broken First,dup@example.com,0901234567,BADMST',
      `Valid Second,DUP@example.com,0901234567,${VALID_MST}`,
      `Third Repeat,dup@example.com,0901234567,${VALID_MST}`,
      `Already Saved,existing@example.com,0909998888,${VALID_MST}`,
    ].join('\n');

    const result = parseAndValidateSignerContacts(csv, {
      existingEmails: ['EXISTING@example.com'],
    });

    expect(result.totalRows).toBe(4);
    expect(result.validCount).toBe(1);
    expect(result.duplicateCount).toBe(2);
    expect(result.errorCount).toBe(1);

    // Row 1 had an invalid MST so it stays error; Row 2 wins for dup@example.com
    expect(result.rows[0]?.status).toBe('error');
    expect(result.rows[1]?.status).toBe('valid');
    expect(result.rows[2]?.status).toBe('duplicate');
    expect(result.rows[2]?.duplicateSource).toBe('batch');
    expect(result.rows[2]?.duplicateOfRowIndex).toBe(2);

    // Row 4 matches existing contact book
    expect(result.rows[3]?.status).toBe('duplicate');
    expect(result.rows[3]?.duplicateSource).toBe('existing');

    // Phone-only duplicates are also flagged in preview (normalizing +84 and 0 prefixes)
    const phoneOnlyDup = parseAndValidateSignerContacts(
      'Name,Phone\nNguyen A,0901234567\nNguyen A,+84 901 234 567',
    );
    expect(phoneOnlyDup.validCount).toBe(1);
    expect(phoneOnlyDup.duplicateCount).toBe(1);
    expect(phoneOnlyDup.rows[1]?.duplicateSource).toBe('batch');
  });

  it('neutralizes HTML tags, control chars, and formula triggers while enforcing max rows', () => {
    expect(neutralizeContactText('=CMD("calc")<script>alert(1)</script>\u202E Alice')).toBe(
      'CMD("calc")alert(1) Alice',
    );
    expect(neutralizeContactText('= +CMD("calc")')).toBe('CMD("calc")');

    const lines = ['Name,Email'];
    for (let i = 1; i <= 5; i += 1) {
      lines.push(`User ${i},user${i}@example.com`);
    }
    const result = parseAndValidateSignerContacts(lines.join('\n'), { maxRows: 3 });
    expect(result.totalRows).toBe(3);
    expect(result.truncatedRowCount).toBe(2);
  });

  it('isolates org-scoped localStorage contact book persistence and enforces #12657 scoped import fencing', async () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: (idx: number) => Array.from(store.keys())[idx] ?? null,
      get length() {
        return store.size;
      },
    };

    const originalWindow = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = { localStorage: fakeStorage };
    try {
      expect(signerContactBookStorageKey('Org-Alpha', 'User-1')).toBe(
        'ludy:sign:signer-contact-book:v1:org-alpha:user-1',
      );
      expect(signerContactBookStorageKey('   ', 'user-1')).toBeNull();
      expect(signerContactBookStorageKey('org-alpha', '')).toBeNull();

      const parsed = parseAndValidateSignerContacts(
        `Name,Email,Phone,MST\nNguyen An,an@example.com,0901234567,${VALID_MST}`,
      );
      const contacts = buildImportedSignerContacts(parsed.validRows, '2026-12-25T00:00:00.000Z');

      const firstSave = saveImportedSignerContacts('org-alpha', 'user-1', contacts);
      expect(firstSave.persisted).toBe(true);
      expect(firstSave.addedCount).toBe(1);
      expect(firstSave.skippedDuplicateCount).toBe(0);

      // Re-importing same contact into org-alpha/user-1 skips duplicate
      const secondSave = saveImportedSignerContacts('org-alpha', 'user-1', contacts);
      expect(secondSave.persisted).toBe(true);
      expect(secondSave.addedCount).toBe(0);
      expect(secondSave.skippedDuplicateCount).toBe(1);

      // Org and user isolation: org-beta and user-2 do not see org-alpha/user-1 contacts
      expect(loadSavedSignerContacts('org-alpha', 'user-1')).toHaveLength(1);
      expect(loadSavedSignerContacts('org-beta', 'user-1')).toHaveLength(0);
      expect(loadSavedSignerContacts('org-alpha', 'user-2')).toHaveLength(0);

      // clearAllSignerContactBooks removes all stored books on sign-out
      store.set('unrelated:key', 'keep');
      clearAllSignerContactBooks();
      expect(loadSavedSignerContacts('org-alpha', 'user-1')).toHaveLength(0);
      expect(store.get('unrelated:key')).toBe('keep');

      // Throwing setItem reports persisted: false instead of silently succeeding
      (globalThis as unknown as { window: unknown }).window = {
        localStorage: {
          ...fakeStorage,
          setItem: () => {
            throw new Error('QuotaExceededError');
          },
        },
      };
      const failedSave = saveImportedSignerContacts('org-alpha', 'user-1', contacts);
      expect(failedSave.persisted).toBe(false);
      expect(failedSave.addedCount).toBe(0);
    } finally {
      (globalThis as unknown as { window: unknown }).window = originalWindow;
    }

    // #12657 session predicate & scoped async execution
    expect(shouldAbortContactImportSession('SIGNED_OUT', null, 'sess-1')).toBe(true);
    expect(shouldAbortContactImportSession('TOKEN_REFRESHED', 'sess-1', 'sess-1')).toBe(false);
    expect(shouldAbortContactImportSession('SIGNED_IN', 'sess-2', 'sess-1')).toBe(true);
    expect(shouldAbortContactImportSession('SIGNED_IN', 'sess-1', 'sess-1')).toBe(false);

    let scopeActive = true;
    const aborted = await executeScopedSignerContactImport({
      contacts: [],
      isScopeCurrent: () => scopeActive,
      persist: async () => {
        scopeActive = false;
        return { addedCount: 1 };
      },
    });
    expect(aborted.status).toBe('aborted');
  });
});

describe('SignerContactImportModal bilingual SSR & i18n parity', () => {
  it('maintains exact VI/EN key parity, <= 140 chars per key, and zero em/en dashes', () => {
    const enMessages = (catalog('en') as { sign: { signer: { contactImport: unknown } } }).sign.signer.contactImport;
    const viMessages = (catalog('vi') as { sign: { signer: { contactImport: unknown } } }).sign.signer.contactImport;

    const enEntries = collectLeafEntries(enMessages).sort((a, b) => a[0].localeCompare(b[0]));
    const viEntries = collectLeafEntries(viMessages).sort((a, b) => a[0].localeCompare(b[0]));

    expect(enEntries.length).toBeGreaterThan(20);
    expect(enEntries.map(([k]) => k)).toEqual(viEntries.map(([k]) => k));

    for (const [key, value] of [...enEntries, ...viEntries]) {
      expect(value.length, `${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `${key} contains em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('renders bilingual SSR markup with min-h-11 touch targets and [overflow-wrap:anywhere]', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(
        <SignerContactImportModal open={true} onOpenChange={() => {}} orgSlug="demo-org" />,
        locale,
      );
      expect(html).toContain('data-testid="signer-contact-import-modal"');
      expect(html).toContain('data-testid="signer-contact-import-textarea"');
      expect(html).toContain('data-testid="signer-contact-import-file-btn"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('[overflow-wrap:anywhere]');
      expect(html).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('SignerContactImportModal mounted DOM interactions', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness> | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    if (domHarness) {
      await domHarness.teardownScopedDom();
      domHarness = null;
    }
  });

  it('parses pasted TSV live, filters by status, and imports only valid contacts with normalized MST', async () => {
    domHarness = createScopedDomHarness();
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    root = createRoot(container as unknown as Element);

    const importedBatches: Array<readonly ImportedSignerContact[]> = [];
    const onImportContacts = vi.fn(async (contacts: readonly ImportedSignerContact[]) => {
      importedBatches.push(contacts);
      return { addedCount: contacts.length };
    });

    await act(async () => {
      root!.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignerContactImportModal
            open={true}
            onOpenChange={() => {}}
            orgSlug="acme-vn"
            existingEmails={['saved@example.com']}
            onImportContacts={onImportContacts}
            readVerifiedSessionOverride={async () => ({ sessionId: 'sess-1' })}
          />
        </IntlProvider>,
      );
    });

    const textarea = byTestId(container, 'signer-contact-import-textarea');
    const tsv = [
      'Họ tên\tEmail\tSố điện thoại\tChức vụ\tMST',
      `Nguyễn Văn A\ta@example.com\t0901234567\tGiám đốc\t${VALID_BRANCH_001_COMPACT}`,
      `Trần Thị B\tsaved@example.com\t0902223333\tKế toán\t${VALID_MST}`,
      'Lỗi MST\terr@example.com\t0903334444\tNhân sự\t012345678901',
    ].join('\n');

    await act(async () => {
      setInputValue(textarea, tsv);
    });

    expect(byTestId(container, 'signer-contact-import-count-total')?.textContent).toContain('3');
    expect(byTestId(container, 'signer-contact-import-count-valid')?.textContent).toContain('1');
    expect(byTestId(container, 'signer-contact-import-count-duplicate')?.textContent).toContain('1');
    expect(byTestId(container, 'signer-contact-import-count-error')?.textContent).toContain('1');
    expect(byTestId(container, 'signer-contact-import-row-mst-1')?.textContent).toContain(VALID_BRANCH_001);

    // Filter to Errors only
    await act(async () => {
      clickNode(byTestId(container, 'signer-contact-import-filter-error'));
    });
    expect(byTestId(container, 'signer-contact-import-row-1')).toBeNull();
    expect(byTestId(container, 'signer-contact-import-row-3')).not.toBeNull();

    // Click 1-click import
    await act(async () => {
      clickNode(byTestId(container, 'signer-contact-import-submit-btn'));
    });

    expect(onImportContacts).toHaveBeenCalledTimes(1);
    expect(importedBatches[0]).toHaveLength(1);
    expect(importedBatches[0]?.[0]).toMatchObject({
      name: 'Nguyễn Văn A',
      email: 'a@example.com',
      phone: '0901234567',
      role: 'Giám đốc',
      mst: VALID_BRANCH_001,
    });
    expect(byTestId(container, 'signer-contact-import-success')).not.toBeNull();
  });

  it('aborts stale async import and clears draft when orgSlug switches mid-flight (#12657)', async () => {
    domHarness = createScopedDomHarness();
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    root = createRoot(container as unknown as Element);

    let resolvePersist: (() => void) | null = null;
    const onContactsSaved = vi.fn();
    const onImportContacts = vi.fn(
      () =>
        new Promise<{ addedCount: number }>((resolve) => {
          resolvePersist = () => resolve({ addedCount: 1 });
        }),
    );

    const renderModal = (slug: string) => (
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SignerContactImportModal
          open={true}
          onOpenChange={() => {}}
          orgSlug={slug}
          onImportContacts={onImportContacts}
          onContactsSaved={onContactsSaved}
          readVerifiedSessionOverride={async () => ({ sessionId: 'sess-1' })}
        />
      </IntlProvider>
    );

    await act(async () => {
      root!.render(renderModal('org-one'));
    });

    await act(async () => {
      setInputValue(
        byTestId(container, 'signer-contact-import-textarea'),
        `Name,Email,MST\nAlice,alice@example.com,${VALID_MST}`,
      );
    });

    await act(async () => {
      clickNode(byTestId(container, 'signer-contact-import-submit-btn'));
    });

    expect(onImportContacts).toHaveBeenCalledTimes(1);

    // Switch active org while persist is still pending
    await act(async () => {
      root!.render(renderModal('org-two'));
    });

    // Draft and preview must be cleared immediately on org switch
    expect(byTestId(container, 'signer-contact-import-textarea')?.value).toBe('');
    expect(byTestId(container, 'signer-contact-import-preview')).toBeNull();

    // Resolve the stale promise from org-one
    await act(async () => {
      resolvePersist?.();
      await Promise.resolve();
    });

    expect(onContactsSaved).not.toHaveBeenCalled();
    expect(byTestId(container, 'signer-contact-import-success')).toBeNull();
  });

  it('fails closed when orgSlug is empty and no custom async importer is provided', async () => {
    domHarness = createScopedDomHarness();
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    root = createRoot(container as unknown as Element);

    await act(async () => {
      root!.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignerContactImportModal open={true} onOpenChange={() => {}} orgSlug="" />
        </IntlProvider>,
      );
    });

    await act(async () => {
      setInputValue(
        byTestId(container, 'signer-contact-import-textarea'),
        `Name,Email,MST\nAlice,alice@example.com,${VALID_MST}`,
      );
    });

    const submitBtn = byTestId(container, 'signer-contact-import-submit-btn');
    expect(submitBtn?.getAttribute('disabled')).not.toBeNull();
  });

  it('shows import error and preserves draft when localStorage setItem throws', async () => {
    domHarness = createScopedDomHarness();
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    root = createRoot(container as unknown as Element);

    const originalLocalStorage = window.localStorage;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
        removeItem: () => {},
        clear: () => {},
        key: () => null,
        length: 0,
      },
    });

    try {
      await act(async () => {
        root!.render(
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <SignerContactImportModal
              open={true}
              onOpenChange={() => {}}
              orgSlug="org-one"
              userId="user-1"
            />
          </IntlProvider>,
        );
      });

      const sample = `Name,Email,MST\nAlice,alice@example.com,${VALID_MST}`;
      await act(async () => {
        setInputValue(byTestId(container, 'signer-contact-import-textarea'), sample);
      });

      await act(async () => {
        clickNode(byTestId(container, 'signer-contact-import-submit-btn'));
      });

      expect(byTestId(container, 'signer-contact-import-error')).not.toBeNull();
      expect(byTestId(container, 'signer-contact-import-success')).toBeNull();
      expect(byTestId(container, 'signer-contact-import-textarea')?.value).toBe(sample);
    } finally {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });
});
