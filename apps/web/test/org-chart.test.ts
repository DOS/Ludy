// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for OrgChart height stability and auto-cycling flow (#13228):
// verifies the 6-position cycle order, viewport/motion/interaction gating, connector highlights per step,
// CSS Grid stack markup (inactive panels aria-hidden with zero interactive descendants), and reduced-motion rules.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OrgChart } from '../src/components/landing/org-chart';
import {
  getOrgConnectorHighlight,
  nextOrgFlowStep,
  ORG_FLOW_INTERVAL_MS,
  ORG_FLOW_ORDER,
  shouldAutoCycleOrgFlow,
  type OrgAutoCycleState,
  type OrgPanelId,
} from '../src/components/landing/org-chart-flow';
import { en } from '../src/content/en';
import { vi } from '../src/content/vi';
import { vietnameseLeft } from './vietnamese';

const WEB_SRC = join(import.meta.dirname, '..', 'src');

describe('OrgChart flow state machine (#13228)', () => {
  it('cycles through all 6 positions in business flow order and loops back to acc', () => {
    expect(ORG_FLOW_ORDER).toEqual(['acc', 'lan', 'tasks', 'social', 'minh', 'tuan']);
    expect(ORG_FLOW_INTERVAL_MS).toBeGreaterThanOrEqual(3500);
    expect(ORG_FLOW_INTERVAL_MS).toBeLessThanOrEqual(4500);

    for (const dict of [vi, en]) {
      expect(Object.keys(dict.agents.panels).sort(), dict.lang).toEqual([...ORG_FLOW_ORDER].sort());
    }

    const visited: OrgPanelId[] = ['acc'];
    for (let i = 0; i < ORG_FLOW_ORDER.length; i++) {
      visited.push(nextOrgFlowStep(visited[visited.length - 1] as OrgPanelId));
    }
    expect(visited).toEqual(['acc', 'lan', 'tasks', 'social', 'minh', 'tuan', 'acc']);
  });

  it('auto-cycles only when visible, motion is allowed, and no interaction pauses it', () => {
    const active: OrgAutoCycleState = {
      inView: true,
      reducedMotion: false,
      isHovering: false,
      isFocused: false,
      userPinned: false,
    };
    expect(shouldAutoCycleOrgFlow(active)).toBe(true);
    expect(shouldAutoCycleOrgFlow({ ...active, inView: false })).toBe(false);
    expect(shouldAutoCycleOrgFlow({ ...active, reducedMotion: true })).toBe(false);
    expect(shouldAutoCycleOrgFlow({ ...active, isHovering: true })).toBe(false);
    expect(shouldAutoCycleOrgFlow({ ...active, isFocused: true })).toBe(false);
    expect(shouldAutoCycleOrgFlow({ ...active, userPinned: true })).toBe(false);
  });

  it('updates connector highlights and flow pulses across every position instead of locking on acc', () => {
    const acc = getOrgConnectorHighlight('acc');
    expect(acc.leftAgentLine).toBe(true);
    expect(acc.leftTravelDot).toBe(true);
    expect(acc.rightTravelDot).toBe(false);
    expect(acc.topTrunk).toBe(false);

    const lan = getOrgConnectorHighlight('lan');
    expect(lan.topTrunk).toBe(true);
    expect(lan.topLeftBar).toBe(true);
    expect(lan.topLeftDrop).toBe(true);
    expect(lan.topRightBar).toBe(false);
    expect(lan.topPulse).toBe('left');
    expect(lan.leftTravelDot).toBe(false);

    const tasks = getOrgConnectorHighlight('tasks');
    expect(tasks.tasksLine).toBe(true);
    expect(tasks.tasksPulse).toBe(true);
    expect(tasks.leftTravelDot).toBe(false);

    const social = getOrgConnectorHighlight('social');
    expect(social.rightAgentLine).toBe(true);
    expect(social.rightTravelDot).toBe(true);
    expect(social.leftTravelDot).toBe(false);

    const minh = getOrgConnectorHighlight('minh');
    expect(minh.topTrunk).toBe(true);
    expect(minh.topRightBar).toBe(true);
    expect(minh.topRightDrop).toBe(true);
    expect(minh.topLeftBar).toBe(false);
    expect(minh.topPulse).toBe('right');

    const tuan = getOrgConnectorHighlight('tuan');
    expect(tuan.topTrunk).toBe(true);
    expect(tuan.topLeftBar).toBe(true);
    expect(tuan.topRightBar).toBe(true);
    expect(tuan.topLeftDrop).toBe(true);
    expect(tuan.topRightDrop).toBe(true);
    expect(tuan.topPulse).toBe('center');
  });
});

describe('OrgChart rendered markup and guardrails (#13228)', () => {
  it('renders all 6 panels in a [grid-area:1/1] height-reserving stack with inactive panels aria-hidden and inert', () => {
    for (const dict of [vi, en]) {
      const html = renderToStaticMarkup(createElement(OrgChart, { dict }));

      // Initial render keeps acc selected and preserves data-org-node on all 6 buttons.
      expect(html.match(/data-org-node=""/g)?.length, dict.lang).toBe(6);
      expect(html.match(/aria-pressed="true"/g)?.length, dict.lang).toBe(1);
      expect(html.match(/aria-pressed="false"/g)?.length, dict.lang).toBe(5);
      expect(html, dict.lang).toContain('data-org-active="acc"');
      expect(html, dict.lang).toContain('aria-live="off"');

      // Initial flow dot is active on Ly -> Lan only.
      expect(html, dict.lang).toContain('data-org-flow-dot="left"');
      expect(html, dict.lang).not.toContain('data-org-flow-dot="right"');

      // Right detail panel stack holds all 6 panels in [grid-area:1/1].
      const detailSplit = html.split('data-org-detail=""');
      expect(detailSplit.length, dict.lang).toBe(2);
      const detailHtml = detailSplit[1] ?? '';

      for (const id of ORG_FLOW_ORDER) {
        expect(detailHtml, `${dict.lang} panel ${id}`).toContain(`data-org-panel="${id}"`);
      }
      expect(detailHtml.match(/\[grid-area:1\/1\]/g)?.length, dict.lang).toBe(6);
      expect(detailHtml.match(/data-active="true"/g)?.length, dict.lang).toBe(1);
      expect(detailHtml.match(/data-active="false"/g)?.length, dict.lang).toBe(5);
      expect(detailHtml, dict.lang).toMatch(/data-org-panel="acc"[^>]*data-active="true"/);
      expect(detailHtml, dict.lang).not.toMatch(/data-org-panel="acc"[^>]*aria-hidden="true"/);

      // Inactive panels must be invisible, non-interactive, and aria-hidden without focusable children or duplicate IDs.
      const inactiveMatches = [...detailHtml.matchAll(/data-active="false"[^>]*>/g)].map((m) => m[0]);
      expect(inactiveMatches.length, dict.lang).toBe(5);
      for (const tag of inactiveMatches) {
        expect(tag, dict.lang).toContain('aria-hidden="true"');
        expect(tag, dict.lang).toContain('invisible');
        expect(tag, dict.lang).toContain('pointer-events-none');
        expect(tag, dict.lang).toContain('select-none');
      }
      expect(detailHtml, dict.lang).not.toMatch(/<(?:button|a|input|select|textarea)\b/i);
      expect(detailHtml, dict.lang).not.toMatch(/\b(?:id|tabindex)=/i);
    }

    // English markup (now containing all 6 stacked panels) must carry zero stray Vietnamese.
    const enText = renderToStaticMarkup(createElement(OrgChart, { dict: en })).replace(/<[^>]+>/g, ' ');
    expect(vietnameseLeft(enText)).toEqual([]);
  });

  it('wires viewport observer, reduced-motion listener, hover/focus/click pause, and reduced-motion CSS', () => {
    const src = readFileSync(join(WEB_SRC, 'components', 'landing', 'org-chart.tsx'), 'utf8');
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain('IntersectionObserver');
    expect(src).toContain("'(prefers-reduced-motion: reduce)'");
    expect(src).toContain('onPointerEnter');
    expect(src).toContain('onPointerLeave');
    expect(src).toContain('onFocus');
    expect(src).toContain('onBlur');
    expect(src).toContain("aria-live={userPinned ? 'polite' : 'off'}");
    expect(src).not.toContain('shadow-2xl');

    const css = readFileSync(join(WEB_SRC, 'app', 'globals.css'), 'utf8');
    expect(css).toContain('@keyframes ludy-org-pulse');
    expect(css).toContain('.org-flow-pulse');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.travel-up,\s*\.org-flow-pulse\s*\{\s*display:\s*none;\s*\}/);
  });

  it('keeps org-chart status chip words intact on narrow mobile screens without overflow-wrap: anywhere (#13938)', () => {
    for (const dict of [vi, en]) {
      const html = renderToStaticMarkup(createElement(OrgChart, { dict }));
      for (const id of ['lan', 'minh'] as const) {
        const nodeMatch = html.match(new RegExp(`data-org-node-id="${id}"[\\s\\S]*?<\\/button>`));
        expect(nodeMatch, `${dict.lang} ${id} node markup`).not.toBeNull();
        const nodeHtml = nodeMatch?.[0] ?? '';
        const label = dict.agents.nodes.find((n) => n.id === id)?.chip?.label ?? '';
        expect(label.length, `${dict.lang} ${id} chip label`).toBeGreaterThan(0);

        const chipMatch = nodeHtml.match(/<span class="inline-flex[^"]*rounded-full[^"]*">[\s\S]*?<\/span>\s*<\/span>/);
        expect(chipMatch, `${dict.lang} ${id} chip markup`).not.toBeNull();
        const chipHtml = chipMatch?.[0] ?? '';
        expect(chipHtml, `${dict.lang} ${id} label`).toContain(label);
        expect(chipHtml, `${dict.lang} ${id} compact padding`).toContain('px-1.5');
        expect(chipHtml, `${dict.lang} ${id} compact gap`).toContain('gap-0.5');
        expect(chipHtml, `${dict.lang} ${id} compact text`).toContain('text-[11px]');
        expect(chipHtml, `${dict.lang} ${id} max-w-full`).toContain('max-w-full');
        expect(chipHtml, `${dict.lang} ${id} break-word`).toContain('[overflow-wrap:break-word]');
        expect(chipHtml, `${dict.lang} ${id} min-w-0`).toContain('min-w-0');
        expect(chipHtml, `${dict.lang} ${id} no hyphens-auto`).not.toContain('hyphens-auto');
        expect(chipHtml, `${dict.lang} ${id} no anywhere`).not.toContain('[overflow-wrap:anywhere]');
      }
    }

    const uiSrc = readFileSync(join(WEB_SRC, 'components', 'landing', 'ui.tsx'), 'utf8');
    expect(uiSrc).toContain('gap-1 px-2 py-0.5 text-xs');
    expect(uiSrc).toContain('gap-0.5 px-1.5 py-0.5 text-[11px] sm:gap-1 sm:px-2 sm:text-xs');
  });
});
