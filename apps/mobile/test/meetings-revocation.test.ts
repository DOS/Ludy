// SPDX-License-Identifier: AGPL-3.0-only
// Unit and behavioral tests for mobile Meetings revocation cache clearing and Open Actions gating (#9217, #9290).
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearRevokedMeetingsQueries,
  resolveMeetingsListAccessState,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = 'user-1';
const MEETING_1 = '00000000-0000-4000-8000-000000000101';

describe('mobile Meetings revocation React Query cache clearing (#9217)', () => {
  it('removes open-actions, detail, transcript-search, prep, and sibling meetings caches for the revoked scope while preserving the failing query and other tenants', () => {
    const qc = new QueryClient();

    const activeListKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;
    const searchListKey = ['meetings', 'list', SERVER, ORG_A, USER_1, 'báo giá'] as const;
    const detailKey = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const openActionsAllKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'all'] as const;
    const openActionsMineKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'mine'] as const;
    const transcriptSearchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_1, 'chiết khấu'] as const;
    const prepKey = ['meetings', 'prep', SERVER, ORG_A, USER_1] as const;
    const transcriptKey = ['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const minutesLinkKey = ['meetings', 'minutes-link', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const linkTargetsKey = ['meetings', 'link-targets', SERVER, ORG_A, USER_1] as const;
    const consentPolicyKey = ['meetings', 'consent-policy', SERVER, ORG_A] as const;

    const otherOrgOpenActionsKey = ['meetings', 'open-actions', SERVER, ORG_B, USER_1, 'all'] as const;
    const otherOrgDetailKey = ['meetings', 'detail', SERVER, ORG_B, USER_1, MEETING_1] as const;
    const otherServerOpenActionsKey = ['meetings', 'open-actions', OTHER_SERVER, ORG_A, USER_1, 'all'] as const;
    const unrelatedApprovalsKey = ['approvals', 'list', SERVER, ORG_A, USER_1] as const;

    for (const key of [
      activeListKey,
      searchListKey,
      detailKey,
      openActionsAllKey,
      openActionsMineKey,
      transcriptSearchKey,
      prepKey,
      transcriptKey,
      minutesLinkKey,
      linkTargetsKey,
      consentPolicyKey,
      otherOrgOpenActionsKey,
      otherOrgDetailKey,
      otherServerOpenActionsKey,
      unrelatedApprovalsKey,
    ]) {
      qc.setQueryData(key, { seeded: key.join(':') });
    }

    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: activeListKey,
    });

    // Revoked tenant's sibling meetings caches are cleared immediately (preventing 30s staleTime leaks).
    expect(qc.getQueryData(searchListKey)).toBeUndefined();
    expect(qc.getQueryData(detailKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsAllKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsMineKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeUndefined();
    expect(qc.getQueryData(prepKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptKey)).toBeUndefined();
    expect(qc.getQueryData(minutesLinkKey)).toBeUndefined();
    expect(qc.getQueryData(linkTargetsKey)).toBeUndefined();
    expect(qc.getQueryData(consentPolicyKey)).toBeUndefined();

    // Preserved query key stays intact so its error banner remains visible, and other scopes stay untouched.
    expect(qc.getQueryData(activeListKey)).toBeDefined();
    expect(qc.getQueryData(otherOrgOpenActionsKey)).toBeDefined();
    expect(qc.getQueryData(otherOrgDetailKey)).toBeDefined();
    expect(qc.getQueryData(otherServerOpenActionsKey)).toBeDefined();
    expect(qc.getQueryData(unrelatedApprovalsKey)).toBeDefined();
  });

  it('clears list and open-actions caches when transcript-search or open-actions revokes access', () => {
    const qc = new QueryClient();
    const listKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;
    const openActionsAllKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'all'] as const;
    const openActionsMineKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'mine'] as const;
    const transcriptSearchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_1, 'hợp đồng'] as const;

    qc.setQueryData(listKey, [{ id: MEETING_1 }]);
    qc.setQueryData(openActionsAllKey, { rows: [{ id: 'a1' }] });
    qc.setQueryData(openActionsMineKey, { rows: [{ id: 'a2' }] });
    qc.setQueryData(transcriptSearchKey, { hits: [] });

    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: transcriptSearchKey,
    });
    expect(qc.getQueryData(listKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsAllKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsMineKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeDefined();

    // When OpenActionsView itself fails, list, transcript-search, and sibling ownerScope caches are cleared.
    qc.setQueryData(listKey, [{ id: MEETING_1 }]);
    qc.setQueryData(openActionsAllKey, { rows: [{ id: 'a1' }] });
    qc.setQueryData(openActionsMineKey, { rows: [{ id: 'a2' }] });
    qc.setQueryData(transcriptSearchKey, { hits: [] });

    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: openActionsMineKey,
    });
    expect(qc.getQueryData(listKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsAllKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsMineKey)).toBeDefined();
  });
});

describe('mobile MeetingsListScreen access & Open Actions gating (#9217)', () => {
  it('blocks OpenActionsView, sub-tab switcher, search controls, record, and prep when module-disabled or auth revoked', () => {
    for (const reason of ['module-disabled', 'auth'] as const) {
      const fromList = resolveMeetingsListAccessState({
        meetingsErrorReason: reason,
        searchErrorReason: null,
        isReadOnly: false,
        role: 'owner',
        subTab: 'actions',
      });
      expect(fromList.isBlocked).toBe(true);
      expect(fromList.isModuleDisabled).toBe(reason === 'module-disabled');
      expect(fromList.isForbidden).toBe(reason === 'auth');
      expect(fromList.showOpenActionsView).toBe(false);
      expect(fromList.showSubTabs).toBe(false);
      expect(fromList.showSearchControls).toBe(false);
      expect(fromList.showRecordButton).toBe(false);
      expect(fromList.showPrepCard).toBe(false);

      const fromSearch = resolveMeetingsListAccessState({
        meetingsErrorReason: null,
        searchErrorReason: reason,
        isReadOnly: false,
        role: 'member',
        subTab: 'actions',
      });
      expect(fromSearch.isBlocked).toBe(true);
      expect(fromSearch.showOpenActionsView).toBe(false);
      expect(fromSearch.showSubTabs).toBe(false);
      expect(fromSearch.showSearchControls).toBe(false);

      const fromChild = resolveMeetingsListAccessState({
        meetingsErrorReason: null,
        searchErrorReason: null,
        childRevocationReason: reason,
        isReadOnly: false,
        role: 'member',
        subTab: 'actions',
      });
      expect(fromChild.isBlocked).toBe(true);
      expect(fromChild.showOpenActionsView).toBe(false);
      expect(fromChild.showSubTabs).toBe(false);
      expect(fromChild.showSearchControls).toBe(false);
    }
  });

  it('allows OpenActionsView and sub-tabs only when active and unblocked, and respects viewer/offline limits', () => {
    const allowed = resolveMeetingsListAccessState({
      meetingsErrorReason: null,
      searchErrorReason: null,
      isReadOnly: false,
      role: 'member',
      subTab: 'actions',
    });
    expect(allowed).toEqual({
      isModuleDisabled: false,
      isForbidden: false,
      isBlocked: false,
      isOffline: false,
      searchIsOffline: false,
      showSubTabs: true,
      showOpenActionsView: true,
      showSearchControls: true,
      showRecordButton: true,
      showPrepCard: true,
    });

    const viewer = resolveMeetingsListAccessState({
      meetingsErrorReason: null,
      searchErrorReason: null,
      isReadOnly: false,
      role: 'viewer',
      subTab: 'meetings',
    });
    expect(viewer.showSubTabs).toBe(true);
    expect(viewer.showOpenActionsView).toBe(false);
    expect(viewer.showSearchControls).toBe(true);
    expect(viewer.showRecordButton).toBe(false);
    expect(viewer.showPrepCard).toBe(false);

    const offline = resolveMeetingsListAccessState({
      meetingsErrorReason: 'offline',
      searchErrorReason: null,
      isReadOnly: false,
      role: 'member',
      subTab: 'actions',
    });
    expect(offline.isBlocked).toBe(false);
    expect(offline.isOffline).toBe(true);
    expect(offline.showSubTabs).toBe(true);
    expect(offline.showOpenActionsView).toBe(true);
  });

  it('wires revocation query clearing and access gating across mobile Meetings screens without importing @ludy/kernel-contract', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const meetingsDir = join(mobileRoot, 'src', 'screens', 'meetings');
    const listSource = readFileSync(join(meetingsDir, 'MeetingsListScreen.tsx'), 'utf8');
    const openActionsSource = readFileSync(join(meetingsDir, 'OpenActionsView.tsx'), 'utf8');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const modelSource = readFileSync(join(meetingsDir, 'model.ts'), 'utf8');

    expect(listSource).toContain('clearRevokedMeetingsQueries');
    expect(listSource).toContain('resolveMeetingsListAccessState');
    expect(listSource).toContain('if (access.showOpenActionsView)');
    expect(listSource).toContain('access.showSubTabs');
    expect(listSource).toContain('access.showSearchControls');
    expect(listSource).toContain('setOpenActionsTotal(null)');

    expect(openActionsSource).toContain('clearRevokedMeetingsQueries');
    expect(openActionsSource).toContain('onScopeRevoked?.(outcome.reason)');
    expect(detailSource).toContain('clearRevokedMeetingsQueries');

    for (const src of [listSource, openActionsSource, detailSource, modelSource]) {
      expect(src).not.toContain('@ludy/kernel-contract');
    }
  });
});
