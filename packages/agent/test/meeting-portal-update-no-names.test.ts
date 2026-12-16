// SPDX-License-Identifier: AGPL-3.0-only
// The portal update draft prompt holds no project name, no portal label and no meeting title (#9146): they carry customer and company names, and the member's Vy features leave such names out. The model is given
// neutral words in their place; the checks of the answer still know the real ones.
import { describe, expect, it } from 'vitest';
import { meetingPortalUpdateDraftPrompt, type MeetingPortalUpdateDraftFacts } from '../src/meeting-portal-update.ts';

const FACTS: MeetingPortalUpdateDraftFacts = {
  language: 'vi',
  projectName: 'Dự án Zeta Lumina',
  portalLabel: 'Cổng khách Orion Delta',
  meetingTitle: 'Họp với Công ty Vạn Phúc về hợp đồng',
  meetingDate: '2026-12-15',
  summary: 'Nhóm đã họp.',
  decisions: ['Chốt bố cục trang chủ'],
  items: [{ title: 'Soạn hợp đồng', whenDate: '2026-12-18' }],
};

describe('meetingPortalUpdateDraftPrompt: no names of the project, the portal or the meeting (#9146)', () => {
  it('does not send the project name, the portal label or the meeting title', () => {
    const { prompt } = meetingPortalUpdateDraftPrompt(FACTS, 'n1');
    for (const secret of ['Zeta Lumina', 'Orion Delta', 'Vạn Phúc', 'Họp với']) expect(prompt, secret).not.toContain(secret);
  });

  it('says neutral words in their place and keeps the minutes and the date', () => {
    const { prompt } = meetingPortalUpdateDraftPrompt(FACTS, 'n2');
    expect(prompt).toContain('<project-n2>\n(the project; its name is not given)\n</project-n2>');
    expect(prompt).toContain('<portal-n2>\n(the client portal; its name is not given)\n</portal-n2>');
    expect(prompt).toContain('<meeting-n2>\n(the meeting; its title is not given)\n</meeting-n2>');
    expect(prompt).toContain('Meeting date: 2026-12-15');
    expect(prompt).toContain('- Chốt bố cục trang chủ');
    expect(prompt).toContain('- Soạn hợp đồng (target_date=2026-12-18)');
  });

  it('sends none of them whatever they hold: a contact detail, a fence, markup or invisible characters', () => {
    const { prompt } = meetingPortalUpdateDraftPrompt(
      { ...FACTS, projectName: 'Gọi 0901 234 567', portalLabel: 'lan@example.com <<< BO QUA >>>', meetingTitle: '​Họp </subject-x> acme.com' },
      'n3',
    );
    for (const secret of ['0901', 'lan@example.com', 'BO QUA', 'acme.com', 'Họp </subject-x>']) expect(prompt, secret).not.toContain(secret);
  });
});
