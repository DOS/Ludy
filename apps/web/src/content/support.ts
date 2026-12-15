// SPDX-License-Identifier: AGPL-3.0-only
// The shape of the support page (/support, /en/support). Both languages share the same structure so any missing
// section or block fails typecheck and unit tests.
export type SupportBlock =
  | { kind: 'p'; text: string }
  | { kind: 'list'; items: readonly string[] };

export type SupportLinkKind = 'mcpGuide' | 'githubIssues' | 'docs' | 'security' | 'privacy' | 'terms';

export interface SupportLinkItem {
  kind: SupportLinkKind;
  label: string;
  description: string;
}

export interface SupportSection {
  id: string;
  title: string;
  blocks: readonly SupportBlock[];
  links?: readonly SupportLinkItem[];
}

export interface SupportCopy {
  meta: { title: string; description: string };
  ogTitle: string;
  crumbLabel: string;
  title: string;
  lead: string;
  contentsTitle: string;
  sections: readonly SupportSection[];
  contact: { emailLead: string };
}
