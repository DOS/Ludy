// Learned account rules (#1399): the normalized text rules match on, and the order a line's account is chosen in.
import { describe, expect, it } from 'vitest';
import {
  bookableLines,
  bookableSaleLines,
  classificationCheck,
  isUnclassifiedLine,
  unclassifiedLineNos,
  UNCLASSIFIED_ACCOUNT,
  descriptionRuleText,
  keywordRuleText,
  matchLearnedRule,
  normalizeRuleText,
  RULE_TEXT_MAX,
  suggestDebitAccount,
  suggestSalesAccount,
  TT133_CODES_CHANGED_IN_TT99,
  type InvoiceLine,
  type LearnedRule,
  type ParsedInvoice,
} from '../src/index.ts';

const line = (description: string, amount = '1000000'): InvoiceLine => ({
  lineNo: 1,
  nature: 'goods',
  code: null,
  description,
  unit: null,
  quantity: null,
  unitPrice: null,
  amount,
  vatRate: '10%',
});

const rule = (over: Partial<LearnedRule> & Pick<LearnedRule, 'id' | 'kind' | 'text' | 'account'>): LearnedRule => ({ vendor: true, label: null, ...over });

describe('rule text', () => {
  it('lowers case, strips Vietnamese marks, reads đ as d and keeps single spaces', () => {
    expect(normalizeRuleText('  Cước Dịch-vụ   INTERNET  (tháng 10/2026) ')).toBe('cuoc dich vu internet thang 10 2026');
    expect(normalizeRuleText('Đồ dùng văn phòng; ĐIỆN, nước')).toBe('do dung van phong dien nuoc');
    // A decomposed string reads the same as a composed one.
    expect(normalizeRuleText('Cước'.normalize('NFD'))).toBe(normalizeRuleText('Cước'.normalize('NFC')));
    // Letters outside the ASCII range that have no base letter are separators.
    expect(normalizeRuleText('服务 phí')).toBe('phi');
  });

  it('drops words with digits from a description, so the month or a number does not make a new item', () => {
    expect(descriptionRuleText('Cước dịch vụ internet tháng 9/2026')).toBe('cuoc dich vu internet thang');
    expect(descriptionRuleText('Cước dịch vụ internet tháng 10/2026')).toBe('cuoc dich vu internet thang');
    expect(descriptionRuleText('Laptop Dell 5420 i7')).toBe('laptop dell');
    // Too little left: no rule.
    expect(descriptionRuleText('12/2026 #3')).toBeNull();
    expect(descriptionRuleText('A 1')).toBeNull();
  });

  it('keeps at most RULE_TEXT_MAX characters, cut at a word', () => {
    const long = descriptionRuleText('dịch vụ '.repeat(60)) ?? '';
    expect(long.length).toBeLessThanOrEqual(RULE_TEXT_MAX);
    expect(long.endsWith(' ')).toBe(false);
    expect(long.split(' ').every((w) => w === 'dich' || w === 'vu')).toBe(true);
    expect(keywordRuleText('x'.repeat(250))).toHaveLength(RULE_TEXT_MAX);
    expect(keywordRuleText(' Chiết khấu ')).toBe('chiet khau');
    expect(keywordRuleText('!')).toBeNull();
  });

  it('matches only text in the shape the database CHECK allows', () => {
    for (const sample of ['Cước dịch vụ', 'Đ-Ơ-N', 'phí   quảng cáo!!', 'x'.repeat(300)]) {
      const text = keywordRuleText(sample);
      expect(text === null || (/^[a-z0-9]+( [a-z0-9]+)*$/.test(text) && text.length >= 2 && text.length <= RULE_TEXT_MAX)).toBe(true);
    }
  });
});

describe('learned rule matching', () => {
  const rules: LearnedRule[] = [
    rule({ id: 'kw-short', kind: 'keyword', text: 'cuoc', account: '6427' }),
    rule({ id: 'kw-long', kind: 'keyword', text: 'cuoc dich vu', account: '6422' }),
    rule({ id: 'desc', kind: 'description', text: 'cuoc dich vu internet thang', account: '242' }),
    rule({ id: 'org-kw', vendor: false, kind: 'keyword', text: 'internet', account: '6423' }),
  ];

  it('prefers the same item, then the longest keyword found as whole words', () => {
    expect(matchLearnedRule('Cước dịch vụ internet tháng 11/2026', rules, true)?.id).toBe('desc');
    expect(matchLearnedRule('Cước dịch vụ truyền hình', rules, true)?.id).toBe('kw-long');
    expect(matchLearnedRule('Cước vận chuyển', rules, true)?.id).toBe('kw-short');
    // Whole words only: "cuocx" is not "cuoc".
    expect(matchLearnedRule('Cuocx abc', rules, true)).toBeNull();
    // Each scope on its own.
    expect(matchLearnedRule('Gói internet', rules, true)).toBeNull();
    expect(matchLearnedRule('Gói internet', rules, false)?.id).toBe('org-kw');
  });

  it('breaks a tie between keywords of the same length by the order given (newest first)', () => {
    const tied = [rule({ id: 'newer', kind: 'keyword', text: 'abc', account: '156' }), rule({ id: 'older', kind: 'keyword', text: 'xyz', account: '152' })];
    expect(matchLearnedRule('xyz abc', tied, true)?.id).toBe('newer');
  });
});

describe('suggestDebitAccount order (#1399)', () => {
  const vendorRule = rule({ id: 'v', kind: 'description', text: 'phi quang cao facebook', account: '6421' });
  const orgRule = rule({ id: 'o', vendor: false, kind: 'keyword', text: 'quang cao', label: 'quảng cáo', account: '6428' });

  it('takes the vendor rule, then the vendor default, then a rule for every vendor, then the built-in keywords', () => {
    expect(suggestDebitAccount(line('Phí quảng cáo Facebook'), '242', [vendorRule, orgRule])).toMatchObject({
      account: '6421',
      rule: { source: 'learned', ruleId: 'v', scope: 'vendor', matchKind: 'description' },
    });
    expect(suggestDebitAccount(line('Phí quảng cáo Google'), '242', [vendorRule, orgRule])).toMatchObject({ account: '242', rule: { source: 'vendor_default' } });
    const shared = suggestDebitAccount(line('Phí quảng cáo Google'), null, [vendorRule, orgRule]);
    expect(shared).toMatchObject({ account: '6428', rule: { source: 'learned', ruleId: 'o', scope: 'org', matchKind: 'keyword' } });
    // The keyword as the member typed it.
    expect(shared.reason).toContain('"quảng cáo"');
    expect(suggestDebitAccount(line('Phí quảng cáo Google'), null, [])).toMatchObject({ account: '6421', rule: { source: 'builtin' } });
    expect(suggestDebitAccount(line('Dịch vụ lạ'), null)).toMatchObject({ account: '6422', rule: { source: 'builtin' } });
  });

  it('marks a line no rule matches as unclassified, never as 6422 (#2091)', () => {
    const suggestion = suggestDebitAccount(line('Khoản không rõ'), null);
    expect(suggestion).toMatchObject({ account: UNCLASSIFIED_ACCOUNT, rule: { source: 'unclassified' } });
    expect(suggestion.reason).toContain('Chưa phân loại');
    // A line the invoice declares a discount is not a guess: it keeps its built-in 6422.
    const discount = { ...line('Chiết khấu thương mại'), nature: 'discount' as const };
    expect(suggestDebitAccount(discount, null, [], true)).toMatchObject({ account: '6422', rule: { source: 'builtin' } });
    // Only a nature the invoice declares counts: one a model read from a photo or PDF is unclassified.
    expect(suggestDebitAccount(discount, null)).toMatchObject({ account: UNCLASSIFIED_ACCOUNT, rule: { source: 'unclassified' } });
    const bySource = (source: 'einvoice_xml' | 'ai') => bookableLines({ source, lines: [{ ...discount, amount: '-200000' }] } as unknown as ParsedInvoice, null)[0];
    expect(bySource('einvoice_xml')).toMatchObject({ account: '6422', accountRule: { source: 'builtin' } });
    expect(bySource('ai')).toMatchObject({ account: UNCLASSIFIED_ACCOUNT, accountRule: { source: 'unclassified' } });
    // A learned rule, the vendor default and a built-in keyword still win over it, unchanged.
    expect(suggestDebitAccount(line('Khoản không rõ'), '156').rule.source).toBe('vendor_default');
    expect(suggestDebitAccount(line('Khoản không rõ'), null, [rule({ id: 'k', kind: 'keyword', text: 'khong ro', account: '5211' })]).rule.source).toBe('learned');
    expect(suggestDebitAccount(line('Phí vận chuyển'), null).rule.source).toBe('builtin');
  });

  it('marks sale lines as proposed by the built-in rule', () => {
    const invoice = {
      lines: [line('Dịch vụ tư vấn')],
    } as unknown as ParsedInvoice;
    expect(bookableSaleLines(invoice)[0]).toMatchObject({ account: '511', accountRule: { source: 'builtin' } });
  });

  it('proposes learned sales rules by specificity and customer scope, ignoring purchase and non-revenue rules', () => {
    const rules: LearnedRule[] = [
      { id: 'p-desc', vendor: true, kind: 'description', text: 'dich vu tu van', label: null, account: '6422', direction: 'purchase' },
      { id: 's-nonrev', vendor: true, kind: 'description', text: 'dich vu tu van', label: null, account: '6422', direction: 'sale' },
      { id: 's-org-kw', vendor: false, kind: 'keyword', text: 'tu van', label: 'tư vấn', account: '5118', direction: 'sale' },
      { id: 's-cust-kw-short', vendor: true, kind: 'keyword', text: 'dich vu', label: 'dịch vụ', account: '5111', direction: 'sale' },
      { id: 's-cust-kw-long', vendor: true, kind: 'keyword', text: 'dich vu tu', label: 'dịch vụ tư', account: '5112', direction: 'sale' },
      { id: 's-cust-desc', vendor: true, kind: 'description', text: 'dich vu tu van', label: null, account: '5113', direction: 'sale' },
    ];
    // Customer description beats customer keywords and org rules, with customer phrasing.
    const descMatch = suggestSalesAccount(line('Dịch vụ tư vấn 11/2026'), rules);
    expect(descMatch).toMatchObject({
      account: '5113',
      rule: { source: 'learned', ruleId: 's-cust-desc', scope: 'vendor', matchKind: 'description' },
    });
    expect(descMatch.reason).toContain('của khách hàng này');

    // Longest customer keyword beats shorter customer keyword and org rule.
    const custKwMatch = suggestSalesAccount(line('Dịch vụ tư liệu'), rules);
    expect(custKwMatch).toMatchObject({
      account: '5112',
      rule: { source: 'learned', ruleId: 's-cust-kw-long', scope: 'vendor', matchKind: 'keyword' },
    });
    expect(custKwMatch.reason).toContain('của khách hàng này');

    // Org-wide sales rule applies when no customer rule matches, without customer phrasing.
    const orgMatch = suggestSalesAccount(line('Hỗ trợ tư vấn'), rules);
    expect(orgMatch).toMatchObject({
      account: '5118',
      rule: { source: 'learned', ruleId: 's-org-kw', scope: 'org', matchKind: 'keyword' },
    });
    expect(orgMatch.reason).not.toContain('của khách hàng này');

    // bookableSaleLines threads learned sales rules while skipping purchase/non-revenue rules.
    const invoice = {
      lines: [line('Dịch vụ tư vấn 11/2026'), line('Sản phẩm khác')],
    } as unknown as ParsedInvoice;
    const proposed = bookableSaleLines(invoice, rules);
    expect(proposed[0]).toMatchObject({ account: '5113', accountRule: { source: 'learned', ruleId: 's-cust-desc' } });
    expect(proposed[1]).toMatchObject({ account: '511', accountRule: { source: 'builtin' } });
  });

  it('ignores sales rules on purchase suggestions and allows valid non-511 revenue accounts on sales', () => {
    const rules: LearnedRule[] = [
      { id: 's-711', vendor: true, kind: 'keyword', text: 'thanh ly', label: 'thanh lý', account: '711', direction: 'sale' },
      { id: 's-3387', vendor: false, kind: 'keyword', text: 'doanh thu chua thuc hien', label: null, account: '3387', direction: 'sale' },
      { id: 's-515', vendor: false, kind: 'keyword', text: 'lai tien gui', label: null, account: '515', direction: 'sale' },
    ];
    expect(suggestSalesAccount(line('Thanh lý tài sản'), rules)).toMatchObject({ account: '711', rule: { source: 'learned', ruleId: 's-711' } });
    expect(suggestSalesAccount(line('Doanh thu chưa thực hiện 2027'), rules)).toMatchObject({ account: '3387', rule: { source: 'learned', ruleId: 's-3387' } });
    expect(suggestSalesAccount(line('Lãi tiền gửi kỳ hạn'), rules)).toMatchObject({ account: '515', rule: { source: 'learned', ruleId: 's-515' } });
    // Purchase suggestions ignore direction: 'sale' rules.
    expect(suggestDebitAccount(line('Thanh lý dịch vụ'), null, rules)).toMatchObject({ account: '6422', rule: { source: 'builtin' } });
  });

  it('ignores rules with omitted direction on sales even when the account is a revenue code (#1452)', () => {
    const omittedDirectionRevenue = rule({ id: 'omitted-5113', kind: 'keyword', text: 'tu van', account: '5113' });
    const omittedDirection511 = rule({ id: 'omitted-511', vendor: false, kind: 'description', text: 'dich vu tu van', account: '511' });
    const explicitSale = rule({ id: 'explicit-sale', kind: 'keyword', text: 'tu van', account: '5118', direction: 'sale' });

    // Omitted direction defaults to 'purchase' and must never match suggestSalesAccount or bookableSaleLines.
    expect(suggestSalesAccount(line('Dịch vụ tư vấn'), [omittedDirectionRevenue, omittedDirection511])).toMatchObject({
      account: '511',
      rule: { source: 'builtin' },
    });
    expect(
      bookableSaleLines({ lines: [line('Dịch vụ tư vấn')] } as unknown as ParsedInvoice, [omittedDirectionRevenue, omittedDirection511])[0],
    ).toMatchObject({
      account: '511',
      accountRule: { source: 'builtin' },
    });

    // Omitted direction still applies on purchase suggestions, while explicit direction: 'sale' matches sales.
    expect(suggestDebitAccount(line('Dịch vụ tư vấn'), null, [omittedDirectionRevenue])).toMatchObject({
      account: '5113',
      rule: { source: 'learned', ruleId: 'omitted-5113' },
    });
    expect(suggestSalesAccount(line('Dịch vụ tư vấn'), [omittedDirectionRevenue, omittedDirection511, explicitSale])).toMatchObject({
      account: '5118',
      rule: { source: 'learned', ruleId: 'explicit-sale' },
    });
  });
});

describe('classification check (#2091)', () => {
  const invoice = (descriptions: string[]) =>
    ({ lines: descriptions.map((d, i) => ({ ...line(d), lineNo: i + 1 })) }) as unknown as ParsedInvoice;

  it('warns with the lines no rule matched and passes when every line has an account', () => {
    const lines = bookableLines(invoice(['Khoản không rõ', 'Phí quảng cáo Google', 'Khoản khác']), null);
    expect(lines.map(isUnclassifiedLine)).toEqual([true, false, true]);
    expect(unclassifiedLineNos(lines)).toEqual([1, 3]);
    expect(classificationCheck(lines)).toMatchObject({ id: 'accounts', status: 'warn', code: 'accounts.unclassified', params: { count: '2', lines: '1, 3' } });
    // A reviewer picked the accounts: the lines are classified (source 'user') and the check passes.
    const picked = lines.map((l) => (isUnclassifiedLine(l) ? { ...l, account: '6422', accountRule: { source: 'user' as const } } : l));
    expect(unclassifiedLineNos(picked)).toEqual([]);
    expect(classificationCheck(picked)).toMatchObject({ id: 'accounts', status: 'pass', code: 'accounts.classified' });
    expect(classificationCheck([])).toBeNull();
  });

  it('treats the placeholder account as unclassified even without its mark', () => {
    expect(isUnclassifiedLine({ account: UNCLASSIFIED_ACCOUNT })).toBe(true);
    expect(isUnclassifiedLine({ account: '6422', accountRule: { source: 'builtin' } })).toBe(false);
    // Legacy stored payloads carrying debitAccount remain readable.
    expect(isUnclassifiedLine({ debitAccount: UNCLASSIFIED_ACCOUNT })).toBe(true);
    expect(isUnclassifiedLine({ debitAccount: '6422', accountRule: { source: 'builtin' } })).toBe(false);
  });

  it('names at most 20 lines and keeps the count whole', () => {
    const lines = Array.from({ length: 30 }, (_, i) => ({ lineNo: i + 1, account: UNCLASSIFIED_ACCOUNT }));
    const check = classificationCheck(lines);
    expect(check?.params?.count).toBe('30');
    expect((check?.params?.lines ?? '').endsWith(', ...')).toBe(true);
    expect((check?.params?.lines ?? '').length).toBeLessThanOrEqual(200);
  });

  it('leaves a sale untouched: its lines are built-in revenue', () => {
    const lines = bookableSaleLines(invoice(['Khoản lạ']));
    expect(unclassifiedLineNos(lines)).toEqual([]);
  });
});

describe('suggestDebitAccount under Circular 99 (#1403)', () => {
  it('proposes TT99 expense accounts for the built-in keywords, and TT133 ones without a regime', () => {
    const tt99 = (text: string, declared = false) => suggestDebitAccount(line(text), null, [], declared, 'tt99');
    expect(tt99('Phí quảng cáo Facebook')).toMatchObject({ account: '6418', rule: { source: 'builtin' } });
    expect(tt99('Cước vận chuyển hàng')).toMatchObject({ account: '6417', rule: { source: 'builtin' } });
    expect(tt99('Cước internet tháng 10')).toMatchObject({ account: '6427', rule: { source: 'builtin' } });
    expect(tt99('Văn phòng phẩm')).toMatchObject({ account: '6422', rule: { source: 'builtin' } });
    // The same on both sides of the split: tools, materials and goods keep their accounts.
    expect(tt99('Nguyên vật liệu')).toMatchObject({ account: '152' });
    expect(tt99('Hàng hóa nhập kho')).toMatchObject({ account: '156' });
    expect(suggestDebitAccount(line('Máy tính xách tay', '35000000'), null, [], false, 'tt99')).toMatchObject({ account: '211' });
    expect(suggestDebitAccount(line('Phí quảng cáo Facebook'), null, [], false)).toMatchObject({ account: '6421' });
    expect(suggestDebitAccount(line('Phí quảng cáo Facebook'), null, [], false, 'tt133')).toMatchObject({ account: '6421' });
    expect(suggestDebitAccount(line('Dịch vụ lạ'), null, [], false, 'tt133')).toMatchObject({ account: '6422' });
  });

  it('leaves a declared discount for a reviewer, which TT133 books to 6422', () => {
    const discount = { ...line('Chiết khấu thương mại'), nature: 'discount' as const };
    expect(suggestDebitAccount(discount, null, [], true, 'tt133')).toMatchObject({ account: '6422' });
    expect(suggestDebitAccount(discount, null, [], true, 'tt99')).toMatchObject({ account: UNCLASSIFIED_ACCOUNT, rule: { source: 'unclassified' } });
  });

  it('passes a vendor default and a learned rule through: the caller filters them by the chart', () => {
    expect(suggestDebitAccount(line('Phí quảng cáo Google'), '6418', [], false, 'tt99')).toMatchObject({ account: '6418', rule: { source: 'vendor_default' } });
  });

  it('names the TT133 codes whose meaning TT99 changed', () => {
    expect([...TT133_CODES_CHANGED_IN_TT99].sort()).toEqual(['211', '3386', '6421', '6422']);
  });

  it('proposes a purchase line under the regime it is given', () => {
    const invoice = { source: 'einvoice_xml', lines: [line('Cước internet')] } as unknown as ParsedInvoice;
    expect(bookableLines(invoice, null, [], 'tt99')[0]).toMatchObject({ account: '6427' });
    expect(bookableLines(invoice, null, [])[0]).toMatchObject({ account: '6422' });
  });
});
