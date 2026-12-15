// SPDX-License-Identifier: AGPL-3.0-only
// The shape of the terms of service page (/terms, /en/terms). Both languages share the same structure so any missing
// section or block fails typecheck and unit tests.
export type TermsBlock =
  | { kind: 'p'; text: string }
  | { kind: 'list'; items: readonly string[] };

export interface TermsSection {
  id: string;
  title: string;
  blocks: readonly TermsBlock[];
}

export interface TermsCopy {
  meta: { title: string; description: string };
  ogTitle: string;
  crumbLabel: string;
  title: string;
  lead: string;
  versionLine: string;
  reviewNotice: string;
  contentsTitle: string;
  sections: readonly TermsSection[];
  links: {
    privacyLead: string;
    privacyLabel: string;
    supportLead: string;
    supportLabel: string;
  };
  contact: { emailLead: string };
}
