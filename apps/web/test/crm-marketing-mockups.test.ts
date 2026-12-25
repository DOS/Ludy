// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for ludy.vn CRM and Marketing mockups (#12550):
// verifies the CRM sales funnel total equals its legend sum in VI and EN, the stacked bar matches legend proportions,
// and neither the Email Marketing mockup nor the CRM sales funnel mockup truncates step, card, stage, or deal labels.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { crmEn } from '../src/content/crm-en';
import { crmVi } from '../src/content/crm-vi';

const WEB_APPS = join(import.meta.dirname, '..', 'src', 'components', 'apps');

function parseLegendMillions(legend: readonly string[]): number[] {
  return legend.map((entry) => {
    const match = entry.match(/(?:^|[^\d.,])(\d+)\s*(?:tr|M)\b/);
    if (!match) {
      throw new Error(`Could not parse million-VND amount from legend entry: ${entry}`);
    }
    return Number(match[1]);
  });
}

function parseTotalVnd(totalValue: string): number {
  const digits = totalValue.replace(/[^\d]/g, '');
  if (digits.length === 0) {
    throw new Error(`Could not parse VND total from: ${totalValue}`);
  }
  return Number(digits);
}

describe('CRM and Marketing product mockups (#12550)', () => {
  it('matches the CRM sales funnel total to the exact sum of its legend in both VI and EN', () => {
    const viLegend = parseLegendMillions(crmVi.fragments.board.legend);
    const enLegend = parseLegendMillions(crmEn.fragments.board.legend);
    const viSumMillions = viLegend.reduce((sum, value) => sum + value, 0);
    const enSumMillions = enLegend.reduce((sum, value) => sum + value, 0);

    expect(viLegend).toEqual(enLegend);
    expect(viSumMillions).toBe(714);
    expect(parseTotalVnd(crmVi.fragments.board.totalValue)).toBe(viSumMillions * 1_000_000);
    expect(parseTotalVnd(crmEn.fragments.board.totalValue)).toBe(enSumMillions * 1_000_000);

    const crmVisuals = readFileSync(join(WEB_APPS, 'crm-visuals.tsx'), 'utf8');
    const segmentsMatch = crmVisuals.match(/BOARD_SEGMENT_MILLIONS\s*=\s*\[([^\]]+)\]/);
    expect(segmentsMatch, 'crm-visuals.tsx should derive stacked bar widths from BOARD_SEGMENT_MILLIONS').not.toBeNull();
    const segmentValues = segmentsMatch![1]!.split(',').map((part) => Number(part.trim()));
    expect(segmentValues).toEqual(viLegend);
  });

  it('does not truncate Email Marketing step or metric card labels in marketing-visuals.tsx', () => {
    const marketingVisuals = readFileSync(join(WEB_APPS, 'marketing-visuals.tsx'), 'utf8');
    expect(marketingVisuals).not.toMatch(/\btruncate\b/);

    for (const expr of [
      '{f.subjectLine}',
      '{f.steps[0]}',
      '{f.steps[1]}',
      '{f.steps[2]}',
      '{f.formTitle}',
      '{f.formMeta}',
      '{f.deliveryTitle}',
      '{f.deliveryNote}',
    ]) {
      expect(marketingVisuals, `marketing-visuals.tsx missing ${expr}`).toContain(expr);
    }
  });

  it('does not truncate CRM sales funnel stage, deal, or party labels in BoardVisual', () => {
    const crmVisuals = readFileSync(join(WEB_APPS, 'crm-visuals.tsx'), 'utf8');
    const boardStart = crmVisuals.indexOf('export function BoardVisual');
    const bookingStart = crmVisuals.indexOf('export function BookingVisual');
    expect(boardStart).toBeGreaterThan(-1);
    expect(bookingStart).toBeGreaterThan(boardStart);

    const boardSource = crmVisuals.slice(boardStart, bookingStart);
    expect(boardSource).toContain('BOARD_SEGMENT_MILLIONS.map');
    expect(boardSource).not.toMatch(/\btruncate\b/);

    for (const expr of ['{stage.name}', '{stage.deal.title}', '{stage.deal.party}']) {
      expect(boardSource, `BoardVisual missing ${expr}`).toContain(expr);
    }
  });
});
