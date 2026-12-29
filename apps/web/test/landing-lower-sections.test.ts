// SPDX-License-Identifier: AGPL-3.0-only
// Lower landing sections tests (#13233): verifies interactive ProductTour step switching and shortcuts,
// all 6 AI coworkers (Vy, Ly, Uy, Dy, My, Ty) + guardrail matrix in Agents, consolidated Trust KPI ribbon
// and Server-vs-AI isolation diagram, dictionary completeness, concise prose budget, and zero em dashes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Agents } from '../src/components/landing/agents';
import { nextTourStep, ProductTour, reduceTourState, type TourState } from '../src/components/landing/product-tour';
import { Trust } from '../src/components/landing/trust';
import { en } from '../src/content/en';
import { globalEn } from '../src/content/global-en';
import { N, team } from '../src/content/roster';
import { STATS } from '../src/content/stats';
import { vi, type Dictionary } from '../src/content/vi';

const LANDING_SRC = join(import.meta.dirname, '..', 'src', 'components', 'landing');

function flattenStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(flattenStrings);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(flattenStrings);
  return [];
}

describe('lower landing sections: ProductTour, Agents, Trust (#13233)', () => {
  it('renders all 6 AI coworkers (Vy, Ly, Uy, Dy, My, Ty) and the visual guardrail matrix in VI and EN', () => {
    const expectedOrder = [N.gm, N.finance, N.marketing, N.sales, N.hr, N.sign];

    for (const [label, dict] of [
      ['vi', vi],
      ['en', en],
      ['globalEn', globalEn],
    ] as const) {
      const lang = dict.lang === 'vi' ? 'vi' : 'en';
      expect(team(lang).map((m) => m.name), `${label} roster order`).toEqual(expectedOrder);
      expect(dict.agents.team.members, `${label} 6 coworkers`).toHaveLength(6);
      expect(dict.agents.matrix.rows, `${label} matrix rows`).toHaveLength(6);

      const html = renderToStaticMarkup(createElement(Agents, { dict }));
      expect(html, `${label} #agents`).toContain('id="agents"');
      for (const name of expectedOrder) {
        expect(html, `${label} renders ${name}`).toContain(name);
      }
      expect(html, `${label} hides reserved system coworker`).not.toContain(N.system);
      expect(html, `${label} autonomous tier`).toContain(dict.agents.matrix.tiers.autonomous);
      expect(html, `${label} approval tier`).toContain(dict.agents.matrix.tiers.approval);
      expect(html, `${label} locked tier`).toContain(dict.agents.matrix.tiers.locked);
      expect(html.toLowerCase(), `${label} no chatbot wording`).not.toContain('chatbot');
    }
  });

  it('cycles ProductTour steps cleanly and renders interactive states with zero-CLS grid stacking', () => {
    expect(nextTourStep('receive', 1)).toBe('draft');
    expect(nextTourStep('draft', 1)).toBe('approve');
    expect(nextTourStep('approve', 1)).toBe('receive');
    expect(nextTourStep('receive', -1)).toBe('approve');

    // Exercise interactive state transitions and real accounting guardrails:
    // A opens the 2FA step first before posting, posted entries ignore E edits and second A presses,
    // and only explicit reset restores the demo.
    let s: TourState = { activeStep: 'receive', approved: false, altAccount: false, paletteOpen: false };
    s = reduceTourState(s, { type: 'step', delta: 1 });
    expect(s.activeStep).toBe('draft');
    s = reduceTourState(s, { type: 'toggle-account' });
    expect(s).toMatchObject({ activeStep: 'draft', altAccount: true, approved: false });
    s = reduceTourState(s, { type: 'approve-key' });
    expect(s).toMatchObject({ activeStep: 'approve', approved: false });
    s = reduceTourState(s, { type: 'approve-key' });
    expect(s).toMatchObject({ activeStep: 'approve', approved: true });
    // Posted entries stay locked against E edits and repeated A presses.
    s = reduceTourState(s, { type: 'toggle-account' });
    expect(s).toMatchObject({ activeStep: 'approve', altAccount: true, approved: true });
    s = reduceTourState(s, { type: 'approve-key' });
    expect(s.approved).toBe(true);
    // Palette toggles cleanly and Esc closes it.
    s = reduceTourState(s, { type: 'toggle-palette' });
    expect(s.paletteOpen).toBe(true);
    s = reduceTourState(s, { type: 'close-palette' });
    expect(s.paletteOpen).toBe(false);
    // Explicit reset unlocks the demo.
    s = reduceTourState(s, { type: 'reset-demo' });
    expect(s.approved).toBe(false);

    for (const [label, dict] of [
      ['vi', vi],
      ['en', en],
      ['globalEn', globalEn],
    ] as const) {
      expect(dict.tour.steps, `${label} 3 steps`).toHaveLength(3);
      expect(dict.keys.items, `${label} 4 shortcut pills`).toHaveLength(4);

      const receiveHtml = renderToStaticMarkup(createElement(ProductTour, { dict, initialStep: 'receive' }));
      expect(receiveHtml, `${label} #quy-trinh`).toContain('id="quy-trinh"');
      expect(receiveHtml, `${label} tablist`).toContain('role="tablist"');
      expect(receiveHtml, `${label} grid stack`).toContain('col-start-1 row-start-1');
      expect(receiveHtml, `${label} 44px tap targets`).toContain('min-h-11');
      expect(receiveHtml, `${label} reduced motion`).toContain('motion-reduce:transition-none');
      expect(receiveHtml, `${label} invoice filename`).toContain(dict.tour.preview.fileName);

      // Keep shortcut buttons in 2 columns on desktop (lg/xl) and without truncation (#13737).
      const groupStart = receiveHtml.indexOf(`aria-label="${dict.tour.shortcutsLabel}"`);
      expect(groupStart, `${label} shortcuts group`).toBeGreaterThan(-1);
      const groupEnd = receiveHtml.indexOf('</div>', groupStart);
      const shortcutsHtml = receiveHtml.slice(groupStart, groupEnd);
      expect(shortcutsHtml, `${label} 2 columns on desktop`).toContain('grid-cols-2 gap-2 md:grid-cols-4 lg:grid-cols-2');
      expect(shortcutsHtml, `${label} no 4-column desktop squeeze`).not.toContain('xl:grid-cols-4');
      expect(shortcutsHtml, `${label} no narrow sm 4-column squeeze`).not.toContain('sm:grid-cols-4');
      expect(shortcutsHtml, `${label} no truncated shortcut labels`).not.toContain('truncate');
      for (const item of dict.keys.items) {
        expect(shortcutsHtml, `${label} shortcut label ${item.label}`).toContain(item.label);
      }

      const draftAltHtml = renderToStaticMarkup(
        createElement(ProductTour, { dict, initialStep: 'draft', initialAltAccount: true }),
      );
      expect(draftAltHtml, `${label} switched account`).toContain(dict.tour.preview.accountAlt.code);
      expect(draftAltHtml, `${label} checks badge`).toContain(dict.tour.preview.checksBadge);

      const approvedHtml = renderToStaticMarkup(
        createElement(ProductTour, { dict, initialStep: 'approve', initialApproved: true }),
      );
      expect(approvedHtml, `${label} approved title`).toContain(dict.tour.preview.approvedTitle);

      const paletteHtml = renderToStaticMarkup(
        createElement(ProductTour, { dict, initialStep: 'receive', initialPaletteOpen: true }),
      );
      expect(paletteHtml, `${label} command bar`).toContain(dict.tour.preview.paletteLabel);
      expect(paletteHtml, `${label} command bar command`).toContain(dict.tour.preview.paletteCommands[0]!.label);
    }
  });

  it('renders Trust KPI ribbon from verified STATS and folds proof items into the isolation diagram', () => {
    for (const [label, dict] of [
      ['vi', vi],
      ['en', en],
      ['globalEn', globalEn],
    ] as const) {
      expect(dict.trust.metrics, `${label} 4 metrics`).toHaveLength(4);
      for (const metric of dict.trust.metrics) {
        expect(metric.key in STATS, `${label} STATS key ${metric.key}`).toBe(true);
      }

      const html = renderToStaticMarkup(createElement(Trust, { dict }));
      expect(html, `${label} #ma-nguon-mo`).toContain('id="ma-nguon-mo"');
      expect(html, `${label} isolation boundary`).toContain(dict.trust.mapBoundary);
      expect(html, `${label} AI off chip`).toContain(dict.trust.mapAiChip);
      for (const card of dict.trust.cards) {
        expect(html, `${label} inline proof ${card.key}`).toContain(card.title);
      }
    }

    const globalHtml = renderToStaticMarkup(createElement(Trust, { dict: globalEn }));
    expect(globalHtml).toContain('Built for global small teams');
    expect(globalHtml).toContain('Global Mode unlocks all operational apps');
  });

  it('keeps tour, keys, agents, and trust copy complete, concise, and free of em/en dashes', () => {
    const dicts: ReadonlyArray<readonly [string, Dictionary]> = [
      ['vi', vi],
      ['en', en],
      ['globalEn', globalEn],
    ];

    for (const [label, dict] of dicts) {
      const sections = {
        tour: dict.tour,
        keys: dict.keys,
        team: dict.agents.team,
        matrix: dict.agents.matrix,
        trust: dict.trust,
      };
      const allStrings = flattenStrings(sections);
      for (const str of allStrings) {
        expect(str.trim().length, `${label} non-empty string`).toBeGreaterThan(0);
        expect(str, `${label} no em/en dash in "${str}"`).not.toMatch(/[\u2013\u2014]/);
      }
      expect(dict.tour.lead.length, `${label} concise tour.lead`).toBeLessThanOrEqual(115);
      for (const step of dict.tour.steps) {
        expect(step.body.length, `${label} concise step.${step.key}.body`).toBeLessThanOrEqual(90);
      }
      expect(dict.agents.team.lead.length, `${label} concise agents.team.lead`).toBeLessThanOrEqual(130);
      expect(dict.trust.lead.length, `${label} concise trust.lead`).toBeLessThanOrEqual(120);
      for (const card of dict.trust.cards) {
        expect(card.body.length, `${label} concise trust.cards.${card.key}`).toBeLessThanOrEqual(125);
      }
    }

    for (const file of ['product-tour.tsx', 'agents.tsx', 'trust.tsx']) {
      const source = readFileSync(join(LANDING_SRC, file), 'utf8');
      expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(source, `${file} no em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
