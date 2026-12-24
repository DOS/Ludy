// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR accessibility tests for All-Staff Policy & Handbook Bulk Send team roster (#12485, Wave 43B Slice 134).
import { SIGN_BULK_MAX_RECIPIENTS } from '@ludy/kernel-contract';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { SignBulkTeamPicker } from '../src/components/sign/sign-bulk-wizard.tsx';
import { analyzeBulkPreflight, cleanBulkDraftRows } from '../src/features/sign/bulk-csv-preflight.ts';
import {
  buildTeamBulkDraftRows,
  countTeamMembersByRole,
  filterTeamMembers,
  normalizeTeamMembers,
  resolveTeamMemberDisplayName,
  selectTeamRosterIds,
  type BulkTeamMemberCandidate,
} from '../src/features/sign/bulk-team-roster.ts';
import enSignChunk from '../src/i18n/chunks/en/sign.ts';
import viSignChunk from '../src/i18n/chunks/vi/sign.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { validateBulkDraftRows } from '../src/lib/sign-bulk-csv.ts';

const SAMPLE_MEMBERS: readonly BulkTeamMemberCandidate[] = [
  { userId: 'u-1', email: 'owner@congty.vn', displayName: 'Nguyễn Văn Ân', role: 'owner' },
  { userId: 'u-2', email: 'admin@congty.vn', displayName: 'Trần Thị Bình', role: 'admin' },
  { userId: 'u-3', email: 'le.cuong@congty.vn', displayName: '  Lê Cường  ', role: 'member' },
  { userId: 'u-4', email: 'pham.dung@congty.vn', displayName: null, role: 'member' },
  { userId: 'u-5', email: 'viewer@congty.vn', displayName: 'Đỗ Thị Lan', role: 'viewer' },
];

describe('bulk-team-roster pure helpers (#12485)', () => {
  it('deduplicates userId and case-insensitive emails cleanly', () => {
    const raw: BulkTeamMemberCandidate[] = [
      ...SAMPLE_MEMBERS,
      { userId: 'u-1', email: 'owner@congty.vn', displayName: 'Duplicate ID', role: 'owner' },
      { userId: 'u-6', email: ' ADMIN@CONGTY.VN ', displayName: 'Duplicate Email', role: 'member' },
    ];

    const normalized = normalizeTeamMembers(raw);
    expect(normalized.members).toHaveLength(5);
    expect(normalized.skippedDuplicateUserIds).toBe(1);
    expect(normalized.skippedDuplicateEmails).toBe(1);
    expect(normalized.members.map((m) => m.userId)).toEqual(['u-1', 'u-2', 'u-3', 'u-4', 'u-5']);
  });

  it('counts and filters workspace members by role and Vietnamese diacritic-insensitive search', () => {
    const counts = countTeamMembersByRole(SAMPLE_MEMBERS);
    expect(counts).toEqual({ all: 5, owner: 1, admin: 1, member: 2, viewer: 1 });

    expect(filterTeamMembers(SAMPLE_MEMBERS, { role: 'member', search: '' }).map((m) => m.userId)).toEqual([
      'u-3',
      'u-4',
    ]);
    expect(filterTeamMembers(SAMPLE_MEMBERS, { role: 'all', search: 'nguyen van an' }).map((m) => m.userId)).toEqual([
      'u-1',
    ]);
    expect(filterTeamMembers(SAMPLE_MEMBERS, { role: 'all', search: 'do thi lan' }).map((m) => m.userId)).toEqual([
      'u-5',
    ]);
    expect(filterTeamMembers(SAMPLE_MEMBERS, { role: 'admin', search: 'congty.vn' }).map((m) => m.userId)).toEqual([
      'u-2',
    ]);
  });

  it('supports 1-click select all, filtered selection, individual exclusion, and 200-recipient batch cap', () => {
    const largeRoster: BulkTeamMemberCandidate[] = Array.from({ length: 215 }, (_, idx) => ({
      userId: `emp-${idx + 1}`,
      email: `emp${idx + 1}@congty.vn`,
      displayName: `Nhân sự ${idx + 1}`,
      role: idx === 0 ? 'owner' : idx < 10 ? 'admin' : 'member',
    }));

    const allResult = selectTeamRosterIds({
      allMembers: largeRoster,
      filteredMembers: largeRoster,
      selectedIds: [],
      action: 'select_all_active',
    });
    expect(allResult.selectedIds).toHaveLength(SIGN_BULK_MAX_RECIPIENTS);
    expect(allResult.capped).toBe(true);
    expect(allResult.skippedOverCap).toBe(15);

    // Exclude one person via toggle
    const afterExclude = selectTeamRosterIds({
      allMembers: largeRoster,
      filteredMembers: largeRoster,
      selectedIds: allResult.selectedIds,
      action: 'toggle',
      targetUserId: 'emp-2',
    });
    expect(afterExclude.selectedIds).toHaveLength(199);
    expect(afterExclude.selectedIds).not.toContain('emp-2');
    expect(afterExclude.capped).toBe(false);

    // Re-add one beyond 200 hits the cap cleanly
    const reAdded = selectTeamRosterIds({
      allMembers: largeRoster,
      filteredMembers: largeRoster,
      selectedIds: afterExclude.selectedIds,
      action: 'toggle',
      targetUserId: 'emp-201',
    });
    expect(reAdded.selectedIds).toHaveLength(200);
    expect(reAdded.capped).toBe(false);

    const overCapToggle = selectTeamRosterIds({
      allMembers: largeRoster,
      filteredMembers: largeRoster,
      selectedIds: reAdded.selectedIds,
      action: 'toggle',
      targetUserId: 'emp-202',
    });
    expect(overCapToggle.selectedIds).toHaveLength(200);
    expect(overCapToggle.capped).toBe(true);
    expect(overCapToggle.skippedOverCap).toBe(1);

    // Filtered clear removes only filtered subset
    const admins = filterTeamMembers(largeRoster, { role: 'admin', search: '' });
    const afterClearAdmins = selectTeamRosterIds({
      allMembers: largeRoster,
      filteredMembers: admins,
      selectedIds: reAdded.selectedIds,
      action: 'clear_filtered',
    });
    expect(afterClearAdmins.selectedIds).toHaveLength(192);

    const cleared = selectTeamRosterIds({
      allMembers: largeRoster,
      filteredMembers: largeRoster,
      selectedIds: afterClearAdmins.selectedIds,
      action: 'clear_all',
    });
    expect(cleared.selectedIds).toEqual([]);
  });

  it('maps selected staff into BulkDraftRowInput compatible with Wave 42D Pre-Flight Dry-Run and validation', () => {
    expect(resolveTeamMemberDisplayName(SAMPLE_MEMBERS[3]!)).toBe('pham.dung');

    const bundle = buildTeamBulkDraftRows({
      members: SAMPLE_MEMBERS,
      selectedIds: ['u-1', 'u-3', 'u-4'],
      mergeOverrides: {
        'u-1': { phong_ban: 'Ban Giám Đốc' },
        'u-3': { phong_ban: '  Kinh Doanh  ' },
        'u-4': { phong_ban: 'Kỹ Thuật' },
      },
    });

    expect(bundle.omittedOverCap).toBe(0);
    expect(bundle.skippedDuplicateEmails).toBe(0);
    expect(bundle.rows).toHaveLength(3);
    expect(bundle.rows.every((r) => r.crmPartyId === null)).toBe(true);
    expect(bundle.rows[2]?.name).toBe('pham.dung');

    // Wave 42D Pre-Flight detects whitespace on u-3 (name + merge var) with 0 blocking errors
    const report = analyzeBulkPreflight({
      rows: bundle.rows,
      rawTable: null,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['phong_ban'],
      requireMergeValues: true,
    });
    expect(report.totalRows).toBe(3);
    expect(report.errorRows).toBe(0);
    expect(report.extraWhitespaceRows).toBe(1);
    expect(report.canAutoClean).toBe(true);
    expect(report.hasBlockingIssues).toBe(false);

    // 1-click cleanup trims whitespace cleanly
    const cleaned = cleanBulkDraftRows(bundle.rows, {
      mergeVariables: ['phong_ban'],
      requireMergeValues: true,
    });
    expect(cleaned.changed).toBe(true);
    expect(cleaned.trimmedRows).toBe(1);
    expect(cleaned.rows[1]?.name).toBe('Lê Cường');
    expect(cleaned.rows[1]?.mergeValues.phong_ban).toBe('Kinh Doanh');

    // Deterministic validation produces ready-to-send Bulk Send recipients
    const validation = validateBulkDraftRows(cleaned.rows, {
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['phong_ban'],
      requireMergeValues: true,
    });
    expect(validation.invalidRows).toBe(0);
    expect(validation.validRecipients).toHaveLength(3);
    expect(validation.validRecipients[0]).toMatchObject({
      rowIndex: 1,
      name: 'Nguyễn Văn Ân',
      email: 'owner@congty.vn',
      crmPartyId: null,
      mergeValues: { phong_ban: 'Ban Giám Đốc' },
    });
  });
});

describe('SignBulkTeamPicker SSR & i18n parity (#12485)', () => {
  it('renders accessible Vietnamese and English internal team picker with >= 44px touch targets and zero em dashes', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        createElement(
          IntlProvider,
          { locale, messages: catalog(locale) },
          createElement(SignBulkTeamPicker, {
            members: SAMPLE_MEMBERS,
            loading: false,
            error: null,
            isFetching: false,
            onRetry: () => {},
            skippedDuplicateEmails: 1,
            selectedIds: ['u-1', 'u-2'],
            roleFilter: 'member',
            onRoleFilterChange: () => {},
            search: '',
            onSearchChange: () => {},
            onSelectAllActive: () => {},
            onSelectFiltered: () => {},
            onClearSelection: () => {},
            onToggleMember: () => {},
            capHit: true,
            hasMergeVariables: true,
          }),
        ),
      );

      expect(html).toContain('data-testid="sign-bulk-team-picker"');
      expect(html).toContain('data-testid="sign-bulk-team-search"');
      expect(html).toContain('data-testid="sign-bulk-team-role-filter"');
      expect(html).toContain('data-testid="sign-bulk-team-select-all-active"');
      expect(html).toContain('data-testid="sign-bulk-team-select-filtered"');
      expect(html).toContain('data-testid="sign-bulk-team-clear"');
      expect(html).toContain('data-testid="sign-bulk-team-cap-alert"');
      expect(html).toContain('data-testid="sign-bulk-team-dedupe-hint"');
      expect(html).toContain('aria-live="polite"');
      expect(html).toContain('min-h-11');
      expect(html).not.toContain('\u2014');
      expect(html).not.toContain('\u2013');
    }
  });

  it('keeps VI and EN i18n keys in parity and extracted into sign chunks with zero em/en dashes', () => {
    const teamKeys = [
      'sourceTabTeam',
      'teamEmptyHint',
      'teamFilteredEmptyHint',
      'teamSearchLabel',
      'teamSearchPlaceholder',
      'teamRoleFilterLabel',
      'teamRoleAll',
      'teamRoleOption',
      'teamSelectAllActive',
      'teamSelectFiltered',
      'teamClearSelection',
      'teamSelectedCount',
      'teamCapNotice',
      'teamDuplicateEmailSkippedHint',
      'teamMergeHint',
    ] as const;

    const viBulk = viCatalog.sign.bulk as Record<string, unknown>;
    const enBulk = en.sign.bulk as Record<string, unknown>;
    const viChunkBulk = (viSignChunk.sign as { bulk: Record<string, unknown> }).bulk;
    const enChunkBulk = (enSignChunk.sign as { bulk: Record<string, unknown> }).bulk;

    for (const key of teamKeys) {
      const viVal = viBulk[key];
      const enVal = enBulk[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viChunkBulk[key]).toBe(viVal);
      expect(enChunkBulk[key]).toBe(enVal);
      expect(viVal as string).not.toMatch(/[\u2013\u2014]/);
      expect(enVal as string).not.toMatch(/[\u2013\u2014]/);
    }

    const viRoles = viBulk.teamRoles as Record<string, string>;
    const enRoles = enBulk.teamRoles as Record<string, string>;
    expect(Object.keys(viRoles).sort()).toEqual(['admin', 'member', 'owner', 'viewer']);
    expect(Object.keys(enRoles).sort()).toEqual(['admin', 'member', 'owner', 'viewer']);
  });
});
