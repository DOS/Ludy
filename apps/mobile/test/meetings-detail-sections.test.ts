// SPDX-License-Identifier: AGPL-3.0-only
// Unit, static preservation, and i18n parity tests for Granola-calm 4-tab MeetingDetailScreen & Post-Meeting Quick-Action Strip (issue #11994, Slice 3).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  buildMobilePostStripModel,
  MEETING_DETAIL_MOBILE_TABS,
  meetingDetailMobileTabLabelKey,
  MOBILE_POST_STRIP_ACTION_KINDS,
  resolveInitialMobileMeetingTab,
  resolveMobilePostStripJumpFlags,
} from '../src/lib/meeting-detail-sections.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

describe('meeting-detail-sections pure helpers (#11994)', () => {
  it('defines the 4 canonical mobile tabs in Web-mirrored order', () => {
    expect(MEETING_DETAIL_MOBILE_TABS).toEqual(['summary', 'transcript', 'followup', 'settings']);
    expect(MEETING_DETAIL_MOBILE_TABS.map(meetingDetailMobileTabLabelKey)).toEqual([
      'meetings.detail.tabs.summary',
      'meetings.detail.tabs.transcript',
      'meetings.detail.tabs.followup',
      'meetings.detail.tabs.settings',
    ]);
  });

  it('resolves initial tab to transcript when initialSegmentId is non-empty, else summary', () => {
    expect(resolveInitialMobileMeetingTab(undefined)).toBe('summary');
    expect(resolveInitialMobileMeetingTab(null)).toBe('summary');
    expect(resolveInitialMobileMeetingTab('')).toBe('summary');
    expect(resolveInitialMobileMeetingTab('   \t\n ')).toBe('summary');
    expect(resolveInitialMobileMeetingTab('00000000-0000-4000-8000-000000000401')).toBe('transcript');
    expect(resolveInitialMobileMeetingTab(' seg-1 ')).toBe('transcript');
  });

  it('builds a deterministic, AI-off compatible Post-Meeting Quick-Action Strip model', () => {
    const full = buildMobilePostStripModel({
      isPublished: true,
      openActionCount: 4,
      cleanActionCount: 2,
      canFollowupEmail: true,
      canChatRecap: true,
      canCopyMinutes: true,
      canJumpNextMeeting: true,
      canJumpMinutesLink: true,
    });

    expect(full.visible).toBe(true);
    expect(full.statusKind).toBe('published');
    expect(full.openActionCount).toBe(4);
    expect(full.cleanActionCount).toBe(2);
    expect(full.actions.map((a) => a.kind)).toEqual([...MOBILE_POST_STRIP_ACTION_KINDS]);
  });

  it('hides the strip cleanly when draft has zero open/clean items and zero permitted actions', () => {
    const empty = buildMobilePostStripModel({
      isPublished: false,
      openActionCount: 0,
      cleanActionCount: 0,
      canFollowupEmail: false,
      canChatRecap: false,
      canCopyMinutes: false,
      canJumpNextMeeting: false,
      canJumpMinutesLink: false,
    });

    expect(empty.visible).toBe(false);
    expect(empty.statusKind).toBe('draft');
    expect(empty.openActionCount).toBe(0);
    expect(empty.cleanActionCount).toBe(0);
    expect(empty.actions).toEqual([]);
  });

  it('normalizes invalid or negative action counts and filters actions strictly by permissions', () => {
    const partial = buildMobilePostStripModel({
      isPublished: false,
      openActionCount: -3,
      cleanActionCount: Number.NaN,
      canFollowupEmail: false,
      canChatRecap: true,
      canCopyMinutes: true,
      canJumpNextMeeting: false,
      canJumpMinutesLink: true,
    });

    expect(partial.visible).toBe(true);
    expect(partial.statusKind).toBe('draft');
    expect(partial.openActionCount).toBe(0);
    expect(partial.cleanActionCount).toBe(0);
    expect(partial.actions.map((a) => a.kind)).toEqual([
      'chat-recap',
      'copy-minutes',
      'minutes-link',
    ]);

    const fractional = buildMobilePostStripModel({
      isPublished: false,
      openActionCount: 2.9,
      cleanActionCount: 1.4,
      canFollowupEmail: false,
      canChatRecap: false,
      canCopyMinutes: false,
      canJumpNextMeeting: false,
      canJumpMinutesLink: false,
    });
    expect(fractional.visible).toBe(true);
    expect(fractional.openActionCount).toBe(2);
    expect(fractional.cleanActionCount).toBe(1);
    expect(fractional.actions).toEqual([]);
  });

  it('gates Next Meeting and Minutes Link jump chips strictly for viewers, non-recorders, and restricted states', () => {
    const base = {
      hasResults: true,
      hasPublishedMinutes: true,
      resultsRestricted: false,
      accessRevoked: false,
      isModuleDisabled: false,
      isNotFound: false,
      isAuthError: false,
      isRecorder: true,
      effectiveIsRecorder: true,
      role: 'member' as const,
    };

    expect(resolveMobilePostStripJumpFlags(base)).toEqual({
      canJumpNextMeeting: true,
      canJumpMinutesLink: true,
    });

    // Viewers never get Next Meeting or Minutes Link jump chips even if isRecorder were true.
    expect(resolveMobilePostStripJumpFlags({ ...base, role: 'viewer' })).toEqual({
      canJumpNextMeeting: false,
      canJumpMinutesLink: false,
    });

    // Non-recorder members never get either jump chip.
    expect(
      resolveMobilePostStripJumpFlags({
        ...base,
        role: 'member',
        isRecorder: false,
        effectiveIsRecorder: false,
      }),
    ).toEqual({
      canJumpNextMeeting: false,
      canJumpMinutesLink: false,
    });

    // Non-recorder owners/admins avoid a dead Minutes Link quick action when 0 links exist.
    expect(
      resolveMobilePostStripJumpFlags({
        ...base,
        role: 'owner',
        isRecorder: false,
        effectiveIsRecorder: false,
      }),
    ).toEqual({
      canJumpNextMeeting: false,
      canJumpMinutesLink: false,
    });
    expect(
      resolveMobilePostStripJumpFlags({
        ...base,
        role: 'admin',
        isRecorder: false,
        effectiveIsRecorder: false,
      }),
    ).toEqual({
      canJumpNextMeeting: false,
      canJumpMinutesLink: false,
    });

    // Recorder owner/admin gets both chips.
    expect(resolveMobilePostStripJumpFlags({ ...base, role: 'owner' })).toEqual({
      canJumpNextMeeting: true,
      canJumpMinutesLink: true,
    });
    expect(resolveMobilePostStripJumpFlags({ ...base, role: 'admin' })).toEqual({
      canJumpNextMeeting: true,
      canJumpMinutesLink: true,
    });

    // Restricted, revoked, unpublished, missing results, or error states hide both chips.
    for (const override of [
      { hasResults: false },
      { hasPublishedMinutes: false },
      { resultsRestricted: true },
      { accessRevoked: true },
      { isModuleDisabled: true },
      { isNotFound: true },
      { isAuthError: true },
    ]) {
      expect(resolveMobilePostStripJumpFlags({ ...base, ...override })).toEqual({
        canJumpNextMeeting: false,
        canJumpMinutesLink: false,
      });
    }
  });
});

describe('MeetingDetailScreen 4-tab structure, jump switching, tenant keys, and hygiene (#11994)', () => {
  const detailSrc = readFileSync(
    join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
    'utf8',
  );
  const helperSrc = readFileSync(
    join(MOBILE_ROOT, 'src/lib/meeting-detail-sections.ts'),
    'utf8',
  );

  it('renders accessible 4-tab bar and Post-Meeting Quick-Action Strip with 44px+ touch targets', () => {
    expect(detailSrc).toContain('MEETING_DETAIL_MOBILE_TABS');
    expect(detailSrc).toContain('resolveInitialMobileMeetingTab(');
    expect(detailSrc).toContain('buildMobilePostStripModel(');
    expect(detailSrc).toContain('accessibilityRole="tablist"');
    expect(detailSrc).toContain('accessibilityRole="tab"');
    expect(detailSrc).toContain('accessibilityState={{ selected }}');
    expect(detailSrc).toContain('minHeight: 44');
    expect(detailSrc).toContain('testID="meeting-detail-post-strip"');
    expect(detailSrc).toContain('testID="meeting-detail-panel-summary"');
    expect(detailSrc).toContain('testID="meeting-detail-panel-transcript"');
    expect(detailSrc).toContain('testID="meeting-detail-panel-followup"');
    expect(detailSrc).toContain('testID="meeting-detail-panel-settings"');
  });

  it('auto-switches to transcript tab on deep-links, citation jumps, chapter/highlight jumps, and audio-segment seeks', () => {
    const switchMatches = detailSrc.match(/setActiveTab\('transcript'\)/g) ?? [];
    expect(switchMatches.length).toBeGreaterThanOrEqual(6);
    expect(detailSrc).toContain("setActiveTab('followup')");
    expect(detailSrc).toContain('resolveMobilePostStripJumpFlags(');
    expect(detailSrc).toContain('canManageMeetingMinutesLinks({ isRecorder, role })');
    expect(detailSrc).toContain("if (activeTab !== 'transcript') return;");
    expect(detailSrc).toContain('pendingFollowupJumpRef.current = kind;');
    expect(detailSrc).toContain('maybeScrollToFollowupTarget(');
    expect(detailSrc).toContain('nextMeetingCardYRef.current = event.nativeEvent.layout.y;');
    expect(detailSrc).toContain('minutesLinkCardYRef.current = event.nativeEvent.layout.y;');
    expect(detailSrc).toContain("if (activeTab !== 'transcript' || event.nativeEvent.layout.height <= 0) return;");
    expect(detailSrc).toContain('if (panelY === null || cardY === null || listY === null');
  });

  it('preserves every existing card, modal, and tenant-scoped key intact', () => {
    const requiredKeys = [
      "key={`labels:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`catch-up:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`overdue-reminder:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`translation:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`followup-replies:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`next-meeting:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`notes:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`brief:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`series-follow:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`context-history:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`chapters:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`highlights:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`tracker-hits:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`speaking-style:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`links:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`speaker-rename:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`transcript-edit:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`word-replace:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`redaction:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`chat-recap:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
      "key={`followup-email:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
    ];
    for (const keySnippet of requiredKeys) {
      expect(detailSrc, `missing ${keySnippet}`).toContain(keySnippet);
    }
    expect(detailSrc).toContain('<AudioMiniPlayerCard');
    expect(detailSrc).toContain('<DraftMinutesCard');
    expect(detailSrc).toContain('<MinutesLinkCard');
    expect(detailSrc).toContain('<AskVyMeetingCard');
  });

  it('obeys SPDX, Hermes regex safety, zero em/en dashes, zero contract imports, and Vy-only UX', () => {
    const forbiddenHermesTokens = [
      `\\${'p'}{`,
      `\\${'P'}{`,
      `(?<${'='}`,
      `(?<${'!'}`,
    ];
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');

    for (const [name, src] of [
      ['meeting-detail-sections.ts', helperSrc],
      ['MeetingDetailScreen.tsx', detailSrc],
    ] as const) {
      expect(src.split('\n')[0], `${name} SPDX`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `${name} em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(src, `${name} console`).not.toMatch(/\bconsole\.(log|warn|error|info|debug|trace)\b/);
      expect(src, `${name} contract`).not.toContain(forbiddenContract);
      expect(src, `${name} coworker chat`).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/u);
      for (const token of forbiddenHermesTokens) {
        expect(src, `${name} Hermes token ${token}`).not.toContain(token);
      }
    }
  });
});

describe('mobile i18n parity for meetings.detail.tabs.* and meetings.detail.postStrip.* (#11994)', () => {
  it('defines matching non-empty vi/en strings with identical placeholders and zero em/en dashes', () => {
    const tabKeys = Object.keys(MESSAGES.vi).filter(
      (key) =>
        key.startsWith('meetings.detail.tabs.') ||
        key.startsWith('meetings.detail.postStrip.'),
    );

    expect(tabKeys.length).toBeGreaterThanOrEqual(20);

    const placeholdersOf = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const key of tabKeys) {
      const viVal = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(typeof viVal, `vi.${key}`).toBe('string');
      expect(typeof enVal, `en.${key}`).toBe('string');
      expect(viVal.trim().length, `vi.${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en.${key}`).toBeGreaterThan(0);
      expect(viVal.length, `vi.${key}`).toBeLessThanOrEqual(140);
      expect(enVal.length, `en.${key}`).toBeLessThanOrEqual(140);
      expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `vi.${key}`).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/u);
      expect(enVal, `en.${key}`).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/u);
      expect(placeholdersOf(viVal), `placeholders.${key}`).toEqual(placeholdersOf(enVal));
    }
  });
});
