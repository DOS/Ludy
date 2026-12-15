// SPDX-License-Identifier: AGPL-3.0-only
// Support page in English: the twin of support-vi.ts with matching sections, blocks, and links.
import { PRIVACY_OPERATOR } from './site';
import type { SupportCopy } from './support';

export const supportEn: SupportCopy = {
  meta: {
    title: 'Support | Ludy',
    description:
      `Official support channels for Ludy Cloud operated by ${PRIVACY_OPERATOR}: email support, Claude and ChatGPT MCP connection guide, GitHub issues, and security reporting.`,
  },
  ogTitle: 'Support',
  crumbLabel: 'Breadcrumb',
  title: 'Support',
  lead: `Need help using Ludy Cloud, self-hosting the open-source stack, or connecting AI apps like Claude and ChatGPT via MCP? Here are the official support channels operated by ${PRIVACY_OPERATOR}.`,
  contentsTitle: 'Contents',
  sections: [
    {
      id: 'contact',
      title: 'Contact support',
      blocks: [
        {
          kind: 'p',
          text: `The Ludy Cloud operations team (${PRIVACY_OPERATOR}) handles account help, technical issues, billing questions, and personal-data requests through the official email address below.`,
        },
        {
          kind: 'list',
          items: [
            'When writing in, include your Ludy organization name, what you were trying to do, and any error message you saw.',
            'Never send passwords, two-factor codes, access tokens, or real customer files over email.',
          ],
        },
      ],
    },
    {
      id: 'mcp',
      title: 'Connecting Claude, ChatGPT, and AI apps via MCP',
      blocks: [
        {
          kind: 'p',
          text: 'Organization owners or admins can connect Claude, ChatGPT, or another MCP-compatible client to Ludy\'s remote MCP endpoint over OAuth 2.1. The default scope is ludy.read (read-only), with optional write scopes ticked individually on the consent page.',
        },
        {
          kind: 'list',
          items: [
            'Disconnect at any time in Ludy under Settings, "Connected AI apps"; access stops immediately.',
            'If an app cannot reach the server, verify that /.well-known/oauth-protected-resource/mcp answers JSON over public https.',
            'Only an organization owner or admin can authorize a company connection; each connection is capped at 2,000 rows per day by default and expires after at most 89 days.',
          ],
        },
      ],
      links: [
        {
          kind: 'mcpGuide',
          label: 'Connect Claude and ChatGPT to Ludy (MCP guide)',
          description: 'Step-by-step setup, available OAuth scopes, and troubleshooting table on GitHub.',
        },
      ],
    },
    {
      id: 'community',
      title: 'Bug reports, open source, and security',
      blocks: [
        {
          kind: 'p',
          text: 'Ludy is open-source software under the AGPL-3.0 license. You can report bugs, browse self-hosting docs, or report a security issue privately through the channels below.',
        },
      ],
      links: [
        {
          kind: 'githubIssues',
          label: 'Report bugs and requests on GitHub Issues',
          description: 'Open a public issue for software bugs or self-hosting questions.',
        },
        {
          kind: 'docs',
          label: 'Open-source documentation and self-hosting',
          description: 'How to run Ludy with docker compose up and browse architecture docs.',
        },
        {
          kind: 'security',
          label: 'Security policy and vulnerability reporting (SECURITY.md)',
          description: 'How to report security vulnerabilities privately instead of opening a public issue.',
        },
      ],
    },
    {
      id: 'legal',
      title: 'Legal pages',
      blocks: [
        {
          kind: 'p',
          text: 'Review how Ludy protects personal data and the terms governing Ludy Cloud on our public legal pages.',
        },
      ],
      links: [
        {
          kind: 'privacy',
          label: 'Privacy policy',
          description: 'What data is handled by the browser extension, Ludy Cloud, and MCP connected AI apps.',
        },
        {
          kind: 'terms',
          label: 'Terms of service',
          description: 'Data ownership, human approval boundaries for AI, and Ludy Cloud usage terms.',
        },
      ],
    },
  ],
  contact: { emailLead: 'Direct support email:' },
};
