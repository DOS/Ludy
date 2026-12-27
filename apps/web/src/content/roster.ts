// SPDX-License-Identifier: AGPL-3.0-only
// The AI coworkers on ludy.vn (DESIGN.md 1.1, issues #2409 and #2440): one roster, keyed by what each coworker COVERS, never
// by name (the owner's decisions, 2026-11-02 and 2026-11-03: Ludy CRM folds into Ludy Engage, default names an org can rename).
// The copy files read the names from here (`N.finance`, `N.sales`), so a name is a change of one line in this file and the copy
// is never edited for it. The app has its own roster by the same keys (packages/kernel-contract/src/coworkers.ts); the two are
// kept in step by hand.
export type CoworkerKey = 'gm' | 'finance' | 'sales' | 'marketing' | 'hr' | 'sign' | 'system';

interface Coworker {
  name: string;
  // The job title, in each language.
  title: { vi: string; en: string };
  // Short domain badge shown in the landing AI team strip.
  domain?: { vi: string; en: string };
  // What the coworker does today, in each language: only work that ships (DESIGN.md 6.2). A coworker with no scope is not
  // shown on the site.
  scope?: { vi: string; en: string };
}

export const ROSTER: Readonly<Record<CoworkerKey, Coworker>> = {
  // The general manager across every app and Ludy Teamwork.
  gm: {
    name: 'Vy',
    title: { vi: 'Tổng quản', en: 'General manager' },
    domain: { vi: 'Điều phối', en: 'Lead' },
    scope: { vi: 'Hỏi đáp, giao việc và điều phối cả đội', en: 'Single Q&A and task dispatch across every app' },
  },
  // Ludy Finance.
  finance: {
    name: 'Ly',
    title: { vi: 'Tài chính', en: 'Finance' },
    domain: { vi: 'Finance', en: 'Finance' },
    scope: { vi: 'Đọc hóa đơn, kiểm số và soạn bút toán', en: 'Reads invoices, checks math and drafts entries' },
  },
  // Ludy CRM: Unified Inbox, social comments, leads/deals pipeline, and customer profiles.
  sales: {
    name: 'Dy',
    title: { vi: 'Bán hàng & CSKH', en: 'Sales & CRM' },
    domain: { vi: 'CRM', en: 'CRM' },
    scope: { vi: 'Hộp thư chung, khách hàng và bán hàng', en: 'Unified Inbox, customers and sales' },
  },
  // Ludy Marketing: social publishing, ads, Email Marketing, and reports.
  marketing: {
    name: 'Uy',
    title: { vi: 'Marketing', en: 'Marketing' },
    domain: { vi: 'Marketing', en: 'Marketing' },
    scope: { vi: 'Đăng bài đa kênh, quảng cáo và email marketing', en: 'Social publishing, ads and email marketing' },
  },
  // Ludy HRM: dedicated HR specialist rolling out (covered by Ly today in app and pricing).
  hr: {
    name: 'My',
    title: { vi: 'Nhân sự', en: 'HR & Payroll' },
    domain: { vi: 'HRM · Sắp ra', en: 'HR · Next' },
    scope: { vi: 'Hồ sơ nhân sự, chấm công và rà bảng lương', en: 'Staff records, timekeeping and payroll checks' },
  },
  // Ludy eSign: dedicated eSign specialist rolling out (covered by Vy today in app).
  sign: {
    name: 'Ty',
    title: { vi: 'Ký số', en: 'eSign' },
    domain: { vi: 'eSign · Sắp ra', en: 'eSign · Next' },
    scope: { vi: 'Soạn hợp đồng, rà điều khoản và theo dõi ký', en: 'Contract drafts, clause checks and signing status' },
  },
  // Reserved: no scope, so the site does not list it.
  system: { name: 'Hy', title: { vi: 'Giám đốc công nghệ', en: 'CTO' } },
};

// The names, by key, for the copy to read: `${N.finance}`.
export const N: Readonly<Record<CoworkerKey, string>> = {
  gm: ROSTER.gm.name,
  finance: ROSTER.finance.name,
  sales: ROSTER.sales.name,
  marketing: ROSTER.marketing.name,
  hr: ROSTER.hr.name,
  sign: ROSTER.sign.name,
  system: ROSTER.system.name,
};

const TEAM_ORDER: readonly CoworkerKey[] = ['gm', 'finance', 'marketing', 'sales', 'hr', 'sign'];

// The team strip of the agents section: all 6 active AI coworkers, the general manager first.
export function team(lang: 'vi' | 'en'): Array<{ key: CoworkerKey; name: string; role: string; domain: string; scope: string }> {
  return TEAM_ORDER.flatMap((key) => {
    const c = ROSTER[key];
    return c.scope ? [{ key, name: c.name, role: c.title[lang], domain: c.domain?.[lang] ?? c.title[lang], scope: c.scope[lang] }] : [];
  });
}
