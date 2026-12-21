// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  cleanTemplateText,
  meetingSettingsProblem,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  SECTIONS_MAX,
  SECTIONS_MIN,
  TEMPLATE_NAME_MAX,
} from '../src/screens/meetings/slice3z-model.ts';

describe('Slice 3z: Org Settings & Templates Governance logic', () => {
  it('detects when video retention is longer than audio', () => {
    expect(meetingSettingsProblem({ audioRetentionDays: 30, videoRetentionDays: 7 })).toBeNull();
    expect(meetingSettingsProblem({ audioRetentionDays: 7, videoRetentionDays: 30 })).toBe('video_longer_than_audio');
    // Audio 0 counts as 7 days
    expect(meetingSettingsProblem({ audioRetentionDays: 0, videoRetentionDays: 7 })).toBeNull();
    expect(meetingSettingsProblem({ audioRetentionDays: 0, videoRetentionDays: 30 })).toBe('video_longer_than_audio');
  });

  it('strips invisible characters and lone surrogates from template strings', () => {
    expect(cleanTemplateText(' \n  My \r\n Title \u200B ')).toBe('My Title');
    expect(cleanTemplateText('Hello \ud83d World')).toBe('Hello World');
  });
});

import { setOrgSettings } from '../src/screens/meetings/actions.ts';


describe('Actions.ts logic', () => {
  it('maps correct error reasons in createOrgTemplate', async () => {
    const { createOrgTemplate } = await import('../src/screens/meetings/actions.ts');
    const mockClient = {
      meetings: {
        template: {
          create: async () => {
            const err = new Error('test');
            (err as any).code = 'MINUTES_TEMPLATE_NAME_TAKEN';
            (err as any).status = 409;
            throw err;
          }
        }
      }
    };
    
    const res = await createOrgTemplate(
      { client: mockClient as any, isOffline: false, onKernelError: () => {} },
      { role: 'admin', name: 'Mẫu', sections: [{ title: 'Nội dung', hint: '' }] },
    );
    expect(res.ok).toBe(false);
    expect((res as any).reason).toBe('minutes-template-name-taken');
  });
  it('prevents setOrgSettings if offline or role lacks permission', async () => {
    const resOff = await setOrgSettings({ isOffline: true } as any, { role: 'admin', settings: {} as any });
    expect(resOff.ok).toBe(false);
    expect((resOff as any).reason).toBe('offline');
    
    const resAuth = await setOrgSettings({ isOffline: false } as any, { role: 'member', settings: {} as any });
    expect(resAuth.ok).toBe(false);
    expect((resAuth as any).reason).toBe('auth');
  });
});

describe('Slice 3z additional logic checks', () => {
  it('adds glossary term successfully', async () => {
    const { addOrgGlossaryTerm } = await import('../src/screens/meetings/actions.ts');
    const mockClient = {
      meetings: {
        glossary: {
          add: async () => ({ termId: '123e4567-e89b-12d3-a456-426614174000' })
        }
      }
    };
    const res = await addOrgGlossaryTerm({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', term: 'Test' });
    if (!res.ok) console.error((res as any).reason);
    expect(res.ok).toBe(true);
  });

  it('strips diacritics', async () => {
    const { removeDiacritics } = await import('../src/screens/meetings/slice3z-model.ts');
    expect(removeDiacritics('Họp báo giá')).toBe('hop bao gia');
  });
  
  it('maps correct error reasons in actions.ts', async () => {
    const { setOrgSettings } = await import('../src/screens/meetings/actions.ts');
    
    const mockClient = {
      meetings: {
        settings: {
          set: async () => {
            const err = new Error('test');
            (err as any).code = 'MEETING_SETTINGS_INVALID';
            (err as any).status = 400;
            throw err;
          }
        }
      }
    };
    
    const res = await setOrgSettings({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', settings: { audioRetentionDays: 0, videoRetentionDays: 7, textRetentionDays: 0 } });
    expect(res.ok).toBe(false);
    expect((res as any).reason).toBe('meeting-settings-invalid');
  });
});

describe('Happy paths for all Slice 3z actions', () => {
  it('creates, updates and archives template', async () => {
    const { createOrgTemplate, updateOrgTemplate, archiveOrgTemplate } = await import('../src/screens/meetings/actions.ts');
    
    const templateId = '11111111-1111-4111-8111-111111111111';
    let called = 0;
    const mockClient = {
      meetings: {
        template: {
          create: async () => { called++; return { templateId, archived: false }; },
          update: async () => { called++; return { templateId, archived: false }; },
          archive: async () => { called++; return { templateId, archived: true }; }
        }
      }
    };
    
    const resCreate = await createOrgTemplate({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', name: 'Test', sections: [{ title: 'Mục 1', hint: '' }] });
    expect(resCreate.ok).toBe(true);
    
    const resUpdate = await updateOrgTemplate({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', templateId, name: 'Test', sections: [{ key: 's1', title: 'Mục 1', hint: '' }] });
    expect(resUpdate.ok).toBe(true);
    
    const resArchive = await archiveOrgTemplate({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', templateId });
    expect(resArchive.ok).toBe(true);
    
    expect(called).toBe(3);
  });
  
  it('updates consent and esign settings', async () => {
    const { setOrgConsentPolicy, setOrgMinutesEsign } = await import('../src/screens/meetings/actions.ts');
    
    const mockClient = {
      meetings: {
        consentPolicy: { set: async () => ({ policy: 'strict' }) },
        minutesEsign: { set: async () => ({ enabled: true }) }
      }
    };
    
    const resConsent = await setOrgConsentPolicy({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', policy: 'strict' });
    expect(resConsent.ok).toBe(true);
    expect((resConsent as any).value.policy).toBe('strict');
    
    const resEsign = await setOrgMinutesEsign({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', enabled: true });
    expect(resEsign.ok).toBe(true);
    expect((resEsign as any).value.enabled).toBe(true);
  });
});


describe('Slice 3z actions tests', () => {
  it('loadOrgSettingsGovernance returns expected data', async () => {
    const { loadOrgSettingsGovernance } = await import('../src/screens/meetings/actions.ts');
    const mockClient = {
      meetings: {
        settings: { get: async () => ({ audioRetentionDays: 0, videoRetentionDays: 7, textRetentionDays: 0 }) },
        consentPolicy: { get: async () => ({ policy: 'standard' }) },
        minutesEsign: { get: async () => ({ enabled: false }) }
      }
    };
    const res = await loadOrgSettingsGovernance({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin' });
    if (!res.ok) console.error((res as any).reason);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.settings.audioRetentionDays).toBe(0);
      expect(res.value.consentPolicy.policy).toBe('standard');
      expect(res.value.minutesEsign.enabled).toBe(false);
    }
  });

  it('loadOrgAdminTemplates returns expected templates', async () => {
    const { loadOrgAdminTemplates } = await import('../src/screens/meetings/actions.ts');
    const templateId = '11111111-1111-4111-8111-111111111111';
    const mockClient = {
      meetings: {
        template: {
          list: async () => ({
            templates: [
              {
                id: templateId,
                name: 'Tpl',
                sections: [{ key: 's1', title: 'Mục 1', hint: '' }],
                archived: false,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
          }),
        },
      },
    };
    const res = await loadOrgAdminTemplates({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin' });
    if (!res.ok) console.error((res as any).reason);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.templates.length).toBe(1);
      expect(res.value.templates[0]?.id).toBe(templateId);
    }
  });
});

  it('clearRevokedMeetingsQueries sweeps Slice 3z query keys', async () => {
    const { clearRevokedMeetingsQueries } = await import('../src/screens/meetings/model.ts');
    let predicate: ((query: any) => boolean) | undefined;
    const mockQc = {
      removeQueries: (opts: any) => {
        if (opts.queryKey?.[0] === 'meetings' && opts.predicate) {
          predicate = opts.predicate;
        }
      }
    };
    clearRevokedMeetingsQueries(mockQc as any, { serverUrl: 'url', orgSlug: 'slug' });
    expect(predicate).toBeDefined();
    
    // Should match
    expect(predicate!({ queryKey: ['meetings', 'org-settings', 'url', 'slug'] })).toBe(true);
    expect(predicate!({ queryKey: ['meetings', 'admin-templates', 'url', 'slug'] })).toBe(true);
    expect(predicate!({ queryKey: ['meetings', 'consent-policy', 'url', 'slug'] })).toBe(true);
    expect(predicate!({ queryKey: ['meetings', 'minutes-esign', 'url', 'slug'] })).toBe(true);
    
    // Should not match other orgs
    expect(predicate!({ queryKey: ['meetings', 'org-settings', 'url', 'slug-other'] })).toBe(false);
    expect(predicate!({ queryKey: ['meetings', 'org-settings', 'url-other', 'slug'] })).toBe(false);
  });

describe('Slice 3z: MeetingsOrgSettingsTab consent policy copy and hygiene (#9916)', () => {
  it('renders both standard (1-click ToS) and strict (written consent box) explanations in VI and EN with mobile guardrails', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const settingsTabSrc = readFileSync(
      join(mobileRoot, 'src/screens/meetings/MeetingsOrgSettingsTab.tsx'),
      'utf8',
    );
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');

    expect(settingsTabSrc).not.toContain(forbiddenContract);
    expect(settingsTabSrc).not.toContain('\u2014');
    expect(settingsTabSrc).toContain("t('meetings.admin.settings.standardNote')");
    expect(settingsTabSrc).toContain("t('meetings.admin.settings.strictNote')");
    expect(settingsTabSrc).toContain("'meetings.admin.settings.consentPolicy.standard'");
    expect(settingsTabSrc).toContain("'meetings.admin.settings.consentPolicy.strict'");
    expect(settingsTabSrc).toContain('accessibilityLabel=');

    expect(MESSAGES.vi['meetings.admin.settings.standardNote']).toContain('1 chạm');
    expect(MESSAGES.vi['meetings.admin.settings.standardNote']).toContain('Điều khoản sử dụng');
    expect(MESSAGES.vi['meetings.admin.settings.strictNote']).toContain('văn bản');

    expect(MESSAGES.en['meetings.admin.settings.standardNote']).toContain('1-click');
    expect(MESSAGES.en['meetings.admin.settings.standardNote']).toContain('Terms of Service');
    expect(MESSAGES.en['meetings.admin.settings.strictNote']).toContain('written-consent');
  });
});

describe('Slice 3z: Org Admin tabs hardening regressions (#10016)', () => {
  const mobileRoot = join(import.meta.dirname, '..');
  const settingsTabSrc = readFileSync(
    join(mobileRoot, 'src/screens/meetings/MeetingsOrgSettingsTab.tsx'),
    'utf8',
  );
  const templatesTabSrc = readFileSync(
    join(mobileRoot, 'src/screens/meetings/MeetingsOrgTemplatesTab.tsx'),
    'utf8',
  );
  const adminModalSrc = readFileSync(
    join(mobileRoot, 'src/screens/meetings/MeetingsOrgAdminModal.tsx'),
    'utf8',
  );

  it('tracks explicit retention edits separately from incoming server snapshots and guards all settings mutations', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const src of [settingsTabSrc, templatesTabSrc, adminModalSrc]) {
      expect(src).not.toContain(forbiddenContract);
      expect(src).not.toContain('\u2014');
    }

    // Settings tab tracks explicit local edits and last synced server baseline instead of `!settingsDirty`.
    expect(settingsTabSrc).toContain('hasLocalEdits');
    expect(settingsTabSrc).toContain('hasLocalEditsRef');
    expect(settingsTabSrc).toContain('lastServerRef');
    expect(settingsTabSrc).not.toContain('|| !settingsDirty)');
    expect(settingsTabSrc).toContain('if (prevServer === null || !hasLocalEditsRef.current)');

    // Disables retention controls and save button while any settings mutation is active, with sync ref guard.
    expect(settingsTabSrc).toContain('const anySaving = savingSettings || savingConsent || savingEsign;');
    expect(settingsTabSrc).toContain('const savingRef = useRef(false);');
    expect(settingsTabSrc).toContain('disabled={isReadOnly || anySaving}');
    expect(settingsTabSrc).toContain('disabled={!settingsDirty || isReadOnly || anySaving}');
    expect(settingsTabSrc).not.toContain('disabled={isReadOnly || savingSettings}');
  });

  it('splits org-settings save sequence tokens and guards handlers synchronously in MeetingsOrgAdminModal', () => {
    expect(adminModalSrc).not.toContain('settingsSaveSeqRef');
    expect(adminModalSrc).toContain('const retentionSaveSeqRef = useRef(0);');
    expect(adminModalSrc).toContain('const consentSaveSeqRef = useRef(0);');
    expect(adminModalSrc).toContain('const esignSaveSeqRef = useRef(0);');
    expect(adminModalSrc).toContain('const retentionSavingRef = useRef(false);');
    expect(adminModalSrc).toContain('const consentSavingRef = useRef(false);');
    expect(adminModalSrc).toContain('const esignSavingRef = useRef(false);');
    expect(adminModalSrc).toContain('const templatesSavingRef = useRef(false);');

    // All three settings sequence refs are incremented in both resetTransientState and session.subscribe.
    expect(adminModalSrc.match(/retentionSaveSeqRef\.current \+= 1;/g)?.length).toBe(2);
    expect(adminModalSrc.match(/consentSaveSeqRef\.current \+= 1;/g)?.length).toBe(2);
    expect(adminModalSrc.match(/esignSaveSeqRef\.current \+= 1;/g)?.length).toBe(2);

    // Each handler uses its own sequence ref.
    expect(adminModalSrc).toContain('const seq = ++retentionSaveSeqRef.current;');
    expect(adminModalSrc).toContain('const seq = ++consentSaveSeqRef.current;');
    expect(adminModalSrc).toContain('const seq = ++esignSaveSeqRef.current;');
  });

  it('requires archive confirmation, tracks per-row busy state, allows read-only archived viewing with View heading, and validates bounds', () => {
    // Explicit confirmation + per-row busy state + synchronous actingRef guard.
    expect(templatesTabSrc).toContain('confirmArchiveId');
    expect(templatesTabSrc).toContain('archivingId');
    expect(templatesTabSrc).toContain('const actingRef = useRef(false);');
    expect(templatesTabSrc).toContain('const isBusy = submitting || archivingId !== null;');
    expect(templatesTabSrc).toContain("t('meetings.admin.templates.archiveConfirmTitle')");
    expect(templatesTabSrc).toContain("t('meetings.admin.templates.archiveConfirmBody')");
    expect(templatesTabSrc).toContain('handleConfirmArchive');
    expect(templatesTabSrc).toContain('busy={isArchivingThis}');

    // Archived templates remain viewable when isReadOnly is true and show View heading.
    expect(templatesTabSrc).toContain("? t('meetings.admin.templates.view')");
    expect(templatesTabSrc).toMatch(
      /label=\{t\('meetings\.admin\.templates\.view'\)\}\s+onPress=\{\(\) => handleEdit\(tpl\)\}\s+disabled=\{isBusy\}/,
    );

    // Code-point-safe duplicate truncation and cleaned code-point / section count validation.
    expect(templatesTabSrc).not.toContain('.substring(0, TEMPLATE_NAME_MAX)');
    expect(templatesTabSrc).toContain('.slice(0, TEMPLATE_NAME_MAX)');
    expect(templatesTabSrc).toContain('cleanSections.length < SECTIONS_MIN || cleanSections.length > SECTIONS_MAX');
    expect(templatesTabSrc).toContain('Array.from(cleanName).length > TEMPLATE_NAME_MAX');
    expect(templatesTabSrc).toContain('Array.from(s.title).length > SECTION_TITLE_MAX');
    expect(templatesTabSrc).toContain('Array.from(s.hint).length > SECTION_HINT_MAX');

    // Confirm VI/EN i18n keys exist for archive confirmation and validation errors.
    for (const key of [
      'meetings.admin.templates.archiveConfirmTitle',
      'meetings.admin.templates.archiveConfirmBody',
      'meetings.admin.templates.view',
      'meetings.admin.templates.errorSectionsInvalid',
      'meetings.admin.templates.copySuffix',
      'meetings.admin.cancel',
    ] as const) {
      expect(MESSAGES.vi[key].trim().length, `vi.${key}`).toBeGreaterThan(0);
      expect(MESSAGES.en[key].trim().length, `en.${key}`).toBeGreaterThan(0);
    }
  });

  it('truncates duplicated emoji template names by code points without creating lone surrogates and enforces cleaned bounds', () => {
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    // 79 ASCII chars + 1 emoji (2 UTF-16 units) = 80 code points; appending copySuffix exceeds TEMPLATE_NAME_MAX.
    const emojiEdgeName = `${'a'.repeat(TEMPLATE_NAME_MAX - 1)}😀`;
    const combined = `${emojiEdgeName}${MESSAGES.en['meetings.admin.templates.copySuffix']}`;

    // Confirm legacy substring(0, TEMPLATE_NAME_MAX) would split the surrogate pair.
    expect(loneSurrogate.test(combined.substring(0, TEMPLATE_NAME_MAX))).toBe(true);

    // Code-point truncation preserves the emoji intact with zero lone surrogates.
    const truncated = Array.from(combined).slice(0, TEMPLATE_NAME_MAX).join('');
    expect(Array.from(truncated).length).toBe(TEMPLATE_NAME_MAX);
    expect(loneSurrogate.test(truncated)).toBe(false);
    expect(cleanTemplateText(truncated)).toBe(emojiEdgeName);

    // Verify cleaned bounds constants match expected contract limits.
    expect(Array.from(cleanTemplateText('a'.repeat(TEMPLATE_NAME_MAX + 1))).length).toBeGreaterThan(
      TEMPLATE_NAME_MAX,
    );
    expect(Array.from(cleanTemplateText('b'.repeat(SECTION_TITLE_MAX + 1))).length).toBeGreaterThan(
      SECTION_TITLE_MAX,
    );
    expect(Array.from(cleanTemplateText('c'.repeat(SECTION_HINT_MAX + 1))).length).toBeGreaterThan(
      SECTION_HINT_MAX,
    );
    expect(SECTIONS_MIN).toBe(1);
    expect(SECTIONS_MAX).toBe(8);
  });
});
