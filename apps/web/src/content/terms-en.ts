// SPDX-License-Identifier: AGPL-3.0-only
// Terms of Service in English: the twin of terms-vi.ts with matching sections and blocks.
import { PRIVACY_OPERATOR } from './site';
import type { TermsCopy } from './terms';

export const termsEn: TermsCopy = {
  meta: {
    title: 'Terms of service | Ludy',
    description:
      `Terms of service for Ludy Cloud, the Ludy browser extension, and the remote MCP endpoint operated by ${PRIVACY_OPERATOR}. Data ownership, AI approval boundaries, and acceptable use.`,
  },
  ogTitle: 'Terms of service',
  crumbLabel: 'Breadcrumb',
  title: 'Terms of service',
  lead: `This page sets out the terms when you and your organization use Ludy Cloud (app.ludy.vn, api.ludy.vn), the Ludy browser extension, and the remote MCP endpoint operated by ${PRIVACY_OPERATOR}.`,
  versionLine: 'Version 1.0, effective 15 December 2026.',
  reviewNotice: 'These terms are being reviewed and may be updated.',
  contentsTitle: 'Contents',
  sections: [
    {
      id: 'scope',
      title: 'Scope',
      blocks: [
        {
          kind: 'p',
          text: `Ludy Cloud (app.ludy.vn and api.ludy.vn) is operated by ${PRIVACY_OPERATOR}. By creating an account or using the service, you agree to these terms on behalf of yourself and the organization you represent.`,
        },
        {
          kind: 'p',
          text: 'Ludy is open-source software released under the AGPL-3.0 license. If your organization self-hosts Ludy on its own server, your use of the software is governed by the AGPL-3.0 license and your organization is solely responsible for operating, securing, and complying with applicable laws for that server.',
        },
      ],
    },
    {
      id: 'accounts',
      title: 'Accounts and organizations',
      blocks: [
        {
          kind: 'list',
          items: [
            'You are responsible for keeping your sign-in credentials, password, and two-factor authentication methods secure.',
            'Organization owners and admins control workspace membership, member roles, and external integrations (including calendars, messaging channels, and AI apps connected through MCP).',
            'You agree to provide accurate registration information and to notify us promptly if you suspect unauthorized access to your account.',
          ],
        },
      ],
    },
    {
      id: 'data',
      title: 'Your data and ownership',
      blocks: [
        {
          kind: 'list',
          items: [
            'Your organization retains full ownership of all accounting books, invoices, documents, customer records, meeting minutes, and notes stored in Ludy Cloud.',
            'You can export your organization data in standard formats at any time.',
            'How Ludy collects, stores, protects, and deletes personal data is described in full in the Privacy policy.',
          ],
        },
      ],
    },
    {
      id: 'ai',
      title: 'AI features and connected AI apps (MCP)',
      blocks: [
        {
          kind: 'list',
          items: [
            'Core Ludy works in full with AI turned off. AI outputs are unverified drafts; a human must always review and approve accounting postings, outgoing messages, and spend.',
            'Connecting an external AI app (such as Claude or ChatGPT) through the remote MCP endpoint and OAuth 2.1 is strictly optional and may only be authorized by an organization owner or admin.',
            'When you authorize an external AI app, the data returned by MCP tools leaves Ludy and is governed by that AI provider\'s own terms and privacy policy. You can revoke access immediately in Ludy Settings.',
          ],
        },
      ],
    },
    {
      id: 'acceptable-use',
      title: 'Acceptable use',
      blocks: [
        {
          kind: 'list',
          items: [
            'Do not use Ludy Cloud for unlawful activity, fraud, unsolicited bulk messaging, or infringing the rights of others.',
            'Do not attempt to bypass tenant isolation, two-factor authentication, rate limits, MCP daily row caps, or other security controls.',
            'When recording meetings or storing customer contact details, your organization is responsible for providing notice and obtaining any consent required by applicable law.',
          ],
        },
      ],
    },
    {
      id: 'availability',
      title: 'Availability and limitation of liability',
      blocks: [
        {
          kind: 'list',
          items: [
            'Ludy Cloud is provided on an as-is basis while under active development and pilot operation; we may perform maintenance, update features, or suspend accounts that pose a risk to service security.',
            'Ludy is business operations software and does not replace legal, tax, or certified accounting advice. Your organization remains responsible for the accuracy of its filings, records, and business decisions.',
            'To the maximum extent permitted by law, we are not liable for indirect damages or losses arising from business decisions, third-party provider outages, or data handled by external AI providers after you authorize a connection.',
          ],
        },
      ],
    },
    {
      id: 'changes',
      title: 'Changes and contact',
      blocks: [
        {
          kind: 'p',
          text: 'These terms are being reviewed and may be updated as Ludy Cloud adds features or changes operations. When updated, the version and effective date at the top of this page change with it.',
        },
      ],
    },
  ],
  links: {
    privacyLead: 'For how personal data is handled, read the',
    privacyLabel: 'Privacy policy',
    supportLead: 'Need technical help or the MCP connection guide? Visit the',
    supportLabel: 'Support page',
  },
  contact: { emailLead: 'Questions about these terms: email' },
};
