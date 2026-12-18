// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { cleanTemplateText, meetingSettingsProblem } from '../src/screens/meetings/slice3z-model.ts';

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
    
    const res = await createOrgTemplate({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', name: 'Mẫu', sections: [] });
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
    
    let called = 0;
    const mockClient = {
      meetings: {
        template: {
          create: async () => { called++; return { templateId: '123' }; },
          update: async () => { called++; return {}; },
          archive: async () => { called++; return {}; }
        }
      }
    };
    
    const resCreate = await createOrgTemplate({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', name: 'Test', sections: [] });
    expect(resCreate.ok).toBe(true);
    
    const resUpdate = await updateOrgTemplate({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', templateId: '123', name: 'Test', sections: [] });
    expect(resUpdate.ok).toBe(true);
    
    const resArchive = await archiveOrgTemplate({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin', templateId: '123' });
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
    const mockClient = {
      meetings: {
        template: { list: async () => ({ templates: [{ id: '1', name: 'Tpl', sections: [], archived: false }] }) }
      }
    };
    const res = await loadOrgAdminTemplates({ client: mockClient as any, isOffline: false, onKernelError: () => {} }, { role: 'admin' });
    if (!res.ok) console.error((res as any).reason);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.templates.length).toBe(1);
      expect(res.value.templates[0]?.id).toBe('1');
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
