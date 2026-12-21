// SPDX-License-Identifier: AGPL-3.0-only
// The Email twin an AI coworker asks with (#6441, epic #3857, E4, issue #3863; ADR-0051 decision 10): sending a campaign that a person has already approved. The call leaves one pending, tainted proposal and
// changes nothing; a rejection changes nothing, ever; an approval runs `email.campaign.schedule` once, as the approver, with every check it has (a verified sender domain, a person's approval of the
// current revision of the campaign) judged then and leaving the proposal pending when it refuses. A time the AI named that has passed by the approval is refused rather than sent at once. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EmailCampaign, EmailSenderDomain, EmailTopic } from '@ludy/kernel-contract';
import { CredentialVault, generateVaultKey, parseVaultKey } from '@ludy/kernel-runtime';
import { EMAIL_DKIM_PROVIDER, configureEmail, emailCommands, emailQueries, newDomainMaterial } from '@ludy/mod-email';
import { ADMIN, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;
const HOUR = 3_600_000;
const TWIN = 'email.campaign.schedule_approved';
const ORIGINAL = 'email.campaign.schedule';

suite('the Email campaign proposal twin (#6441)', () => {
  let h: Harness;
  let topicId = '';
  let audienceId = '';
  let vault: CredentialVault;
  let verified = false;
  beforeAll(async () => {
    h = await startHarness('engage_email', { commands: emailCommands, queries: emailQueries });
    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    topicId = (await exec<EmailTopic>('email.topic.create', { name: 'Bản tin tháng', preferenceText: 'Cập nhật mỗi tháng', isDefault: true })).id;
    audienceId = (await exec<{ id: string }>('email.audience.create', { kind: 'list', name: 'Tệp tháng 12' })).id;
  }, 300_000);
  afterAll(async () => {
    await h?.stop();
  });

  const exec = <O = unknown>(command: string, input: unknown) => h.runtime.execute<O>(command, input, { actor: h.person(h.owner), orgId: h.orgId });
  // The sender domain the original needs before it schedules anything: added by the owner and checked by the system, as the screens and the sweep do it.
  async function verifyDomain() {
    if (verified) return;
    const domain = 'congty-proposal.example.com';
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, { orgId: h.orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: domain });
    const created = await exec<EmailSenderDomain>('email.sender_domain.add', {
      domain,
      dkimSelector: material.dkimSelector,
      dkimPublicKey: material.dkimPublicKey,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    await h.system('email.campaign', 'email.sender_domain.record_check', { id: created.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false });
    verified = true;
  }
  const make = async (name: string) =>
    (await exec<EmailCampaign>('email.campaign.create', { name, topicId, audienceId, locale: 'vi', fromLocalPart: 'news', subject: `Ưu đãi ${name}`, preheader: '', blocks: [{ type: 'text', text: 'Xin chào bạn' }] })).id;
  // A campaign a person has submitted and approved, as the screens do it.
  async function approved(name = 'Khuyến mãi tháng 12') {
    const id = await make(name);
    await exec('email.campaign.submit', { id });
    await exec('email.campaign.decide', { id, decision: 'approved' });
    return id;
  }
  const row = async (id: string) => (await h.q<{ status: string; scheduled_at: Date | null; revision: number }>('SELECT status, scheduled_at, revision FROM ludy_email.campaign WHERE org_id = $1 AND id = $2', [h.orgId, id])).rows[0];

  it('refuses a send at the approval while the sender domain is not verified, keeps the ask pending, and sends it once the domain is', async () => {
    // First in the file: nothing has verified the org\'s sender domain yet, so the original refuses as it does for a person.
    const id = await approved('Chưa có tên miền');
    const { actor } = await h.grant();
    const made = await h.propose(actor, TWIN, { id });
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'MARKETING_DOMAIN_REQUIRED' });
    expect((await h.proposal(made.proposalId)).status).toBe('pending');
    expect(await h.executions(ORIGINAL, made.proposalId)).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'approved', scheduled_at: null });
    // The domain is verified while the ask waits: the same ask is approved and goes, once.
    await verifyDomain();
    await h.approve(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('executed');
    expect(await h.executions(ORIGINAL, made.proposalId)).toBe(1);
    expect((await row(id))?.status).toBe('scheduled');
  });

  it('waits as a tainted proposal, schedules nothing until a person approves, then schedules once at the time asked', async () => {
    await verifyDomain();
    const id = await approved();
    const { actor } = await h.grant();
    const sendAt = new Date(Date.now() + 3 * HOUR).toISOString();
    const payload = { id, sendAt };
    const made = await h.propose(actor, TWIN, payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: TWIN, kind: 'email.campaign_schedule', tainted: true, payload });
    expect((await h.proposal(made.proposalId)).requested_by_grant).not.toBeNull();
    // The original never ran for this ask: the campaign is still approved and nothing is scheduled.
    const ranBefore = await h.ran(ORIGINAL);
    expect(await row(id)).toMatchObject({ status: 'approved', scheduled_at: null });

    await h.approve(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('executed');
    expect(await h.executions(ORIGINAL, made.proposalId)).toBe(1);
    const after = await row(id);
    expect(after?.status).toBe('scheduled');
    expect(after?.scheduled_at?.toISOString()).toBe(sendAt);
    // The audit row of the twin names the original it ran, and the proposal's own result is the campaign as the original answered it.
    // (Under this proposal only: the first test of the file already approved one ask of the twin.)
    const twinRows = (await h.q<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' AND proposal_id::text = $3`, [h.orgId, TWIN, made.proposalId])).rows;
    expect(twinRows).toHaveLength(1);
    expect(twinRows[0]?.detail).toMatchObject({ approved_command: ORIGINAL });
    // A second approval finds nothing to approve: no second schedule.
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(await h.executions(ORIGINAL, made.proposalId)).toBe(1);
    expect(await h.ran(ORIGINAL)).toBe(ranBefore + 1);
  });

  it('a proposal that names no time is the ask to send as soon as a person approves, and not before', async () => {
    await verifyDomain();
    const id = await approved('Gửi ngay khi duyệt');
    const { actor } = await h.grant();
    const made = await h.propose(actor, TWIN, { id });
    expect(await row(id)).toMatchObject({ status: 'approved', scheduled_at: null });
    const before = Date.now();
    await h.approve(made.proposalId);
    const after = await row(id);
    expect(after?.status).toBe('scheduled');
    // Scheduled for the moment of the approval, not for a time the AI chose.
    expect(after?.scheduled_at?.getTime() ?? 0).toBeLessThanOrEqual(Date.now());
    expect(after?.scheduled_at?.getTime() ?? 0).toBeGreaterThanOrEqual(before - 5_000);
  });

  it('a rejected proposal never schedules anything, whatever is tried after it', async () => {
    await verifyDomain();
    const id = await approved('Bị từ chối');
    const { actor } = await h.grant();
    const made = await h.propose(actor, TWIN, { id, sendAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    await h.reject(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('rejected');
    await expect(h.approve(made.proposalId)).rejects.toBeDefined();
    expect(await h.executions(ORIGINAL, made.proposalId)).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'approved', scheduled_at: null });
  });

  it('the checks of the original run at the approval and a refusal leaves the proposal pending: a campaign nobody approved, one edited after the ask, and a time that has passed', async () => {
    await verifyDomain();
    const { actor } = await h.grant();
    // A draft that no person approved: the AI cannot approve it, so the ask is refused when a person tries to approve it.
    const draft = await make('Chưa duyệt');
    const asked = await h.propose(actor, TWIN, { id: draft });
    await expect(h.approve(asked.proposalId)).rejects.toMatchObject({ code: 'CAMPAIGN_APPROVAL_REQUIRED' });
    expect((await h.proposal(asked.proposalId)).status).toBe('pending');
    expect(await row(draft)).toMatchObject({ status: 'draft', scheduled_at: null });

    // A campaign edited while the ask waits goes back to a draft with a new revision, and the approval of the old revision does not cover it.
    const id = await approved('Sửa sau khi đề xuất');
    const edited = await h.propose(actor, TWIN, { id });
    await exec('email.campaign.update', { id, name: 'Sửa sau khi đề xuất', topicId, audienceId, locale: 'vi', fromLocalPart: 'news', subject: 'Nội dung đã khác', preheader: '', blocks: [{ type: 'text', text: 'Nội dung mới' }] });
    expect(await row(id)).toMatchObject({ status: 'draft', revision: 2 });
    await expect(h.approve(edited.proposalId)).rejects.toMatchObject({ code: 'CAMPAIGN_APPROVAL_REQUIRED' });
    expect((await h.proposal(edited.proposalId)).status).toBe('pending');
    expect(await h.executions(ORIGINAL, edited.proposalId)).toBe(0);

    // A time the AI named that has passed by the approval is not turned into "now": the approver is told, nothing is scheduled, and the ask stays pending to be rejected.
    const late = await approved('Quá giờ');
    const past = await h.propose(actor, TWIN, { id: late, sendAt: new Date(Date.now() - HOUR).toISOString() });
    await expect(h.approve(past.proposalId)).rejects.toMatchObject({ code: 'PROPOSAL_SEND_TIME_PASSED', status: 409 });
    expect((await h.proposal(past.proposalId)).status).toBe('pending');
    expect(await row(late)).toMatchObject({ status: 'approved', scheduled_at: null });
    expect(await h.executions(ORIGINAL, past.proposalId)).toBe(0);
  });

  it('is called by an AI app only as a proposal: the twin is not a command a person or a grant runs, a key outside the original\'s input is refused, and a grant without the scope cannot ask', async () => {
    await verifyDomain();
    const id = await approved('Chỉ qua đề xuất');
    const { actor } = await h.grant();
    // The twin runs only from an approved proposal: a person calling it is refused, and so is a payload that smuggles a key or an idempotency key of its own.
    await expect(exec(TWIN, { payload: { id } })).rejects.toMatchObject({ status: 403 });
    await expect(h.propose(actor, TWIN, { id, approvedBy: 'manager' })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { id, sendAt: '2030-01-01 09:00' })).rejects.toBeDefined();
    // A grant that holds the read scope alone, or the ads scope alone, cannot ask for an Email send.
    for (const scopes of [[], ['ludy.ads.draft']]) {
      const { actor: weak } = await h.grant(scopes);
      await expect(h.propose(weak, TWIN, { id })).rejects.toBeDefined();
    }
    expect(await row(id)).toMatchObject({ status: 'approved', scheduled_at: null });
  });

  it('proposes a new draft drip sequence (ai_drafted=true, status=draft, approved_content_hash=null), pauses an active sequence, and pauses a scheduled campaign (#10763)', async () => {
    await verifyDomain();
    const { actor } = await h.grant();

    // 1. Sequence draft proposal creates a draft with ai_drafted=true and never activates it.
    const seqDraftPayload = {
      name: 'Chuỗi chào mừng từ Uy',
      topicId,
      steps: [
        {
          stepOrder: 1,
          delayHours: 0,
          locale: 'vi',
          subject: '[QC] Chào mừng bạn mới',
          blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
        },
      ],
    };
    const draftAsk = await h.propose(actor, 'email.sequence.create_approved', seqDraftPayload);
    expect(await h.proposal(draftAsk.proposalId)).toMatchObject({
      status: 'pending',
      command: 'email.sequence.create_approved',
      kind: 'email.sequence_create',
      tainted: true,
    });
    expect(await h.executions('email.sequence.create', draftAsk.proposalId)).toBe(0);

    await h.approve(draftAsk.proposalId);
    expect((await h.proposal(draftAsk.proposalId)).status).toBe('executed');
    expect(await h.executions('email.sequence.create', draftAsk.proposalId)).toBe(1);
    const createdSeq = (
      await h.q<{ id: string; status: string; ai_drafted: boolean; approved_content_hash: string | null }>(
        'SELECT id, status, ai_drafted, approved_content_hash FROM ludy_email.sequence WHERE org_id = $1 AND name = $2',
        [h.orgId, 'Chuỗi chào mừng từ Uy'],
      )
    ).rows[0];
    expect(createdSeq).toMatchObject({ status: 'draft', ai_drafted: true, approved_content_hash: null });

    // 2. Pausing a draft sequence is refused at approval; once human submits and approves it to active, pause succeeds.
    const seqId = createdSeq!.id;
    const pauseSeqAsk = await h.propose(actor, 'email.sequence.pause_approved', { id: seqId });
    await expect(h.approve(pauseSeqAsk.proposalId)).rejects.toMatchObject({ code: 'SEQUENCE_NOT_ACTIVE', status: 409 });
    expect((await h.proposal(pauseSeqAsk.proposalId)).status).toBe('pending');

    const submitted = await exec<{ currentContentHash: string }>('email.sequence.submit', { id: seqId });
    await exec('email.sequence.decide', { id: seqId, decision: 'approve', expectedContentHash: submitted.currentContentHash });
    await h.approve(pauseSeqAsk.proposalId);
    expect((await h.proposal(pauseSeqAsk.proposalId)).status).toBe('executed');
    expect(
      (await h.q<{ status: string }>('SELECT status FROM ludy_email.sequence WHERE org_id = $1 AND id = $2', [h.orgId, seqId])).rows[0]?.status,
    ).toBe('paused');

    // 3. Pausing an approved (unscheduled) campaign is refused; once scheduled, pause succeeds.
    const campId = await approved('Chiến dịch cần tạm dừng');
    const pauseCampAsk = await h.propose(actor, 'email.campaign.pause_approved', { id: campId });
    await expect(h.approve(pauseCampAsk.proposalId)).rejects.toMatchObject({ code: 'CAMPAIGN_CANNOT_PAUSE', status: 409 });
    expect((await h.proposal(pauseCampAsk.proposalId)).status).toBe('pending');

    await exec('email.campaign.schedule', { id: campId, sendAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    await h.approve(pauseCampAsk.proposalId);
    expect((await h.proposal(pauseCampAsk.proposalId)).status).toBe('executed');
    expect((await row(campId))?.status).toBe('paused');
  });
});
