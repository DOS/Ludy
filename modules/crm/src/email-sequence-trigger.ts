// SPDX-License-Identifier: AGPL-3.0-only
// Cross-module CRM -> Email drip sequence trigger helper (#11817):
// - Keeps CRM and Email strictly decoupled (zero cross-module raw SQL; invokes email.sequence.enroll_for_crm_trigger via ctx.tryRun)
// - Runs only for human browser or system actors (never aborts MCP/extension/agent/memberVy CRM commands)
// - Checks command presence and org-level appEnabled('email') before ctx.tryRun so disabled Email apps never emit spurious MODULE_OFF audit rows
import type { EmailSequenceCrmTriggerInput } from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';

export async function triggerEmailSequencesForCrm(
  ctx: CommandContext,
  payload: EmailSequenceCrmTriggerInput,
): Promise<void> {
  const eligibleActor =
    ctx.actor.type === 'system' ||
    (ctx.actor.type === 'user' &&
      !ctx.actor.mcp &&
      !ctx.actor.extension &&
      !ctx.actor.bot &&
      !ctx.agent &&
      !ctx.memberVy &&
      !ctx.memberBriefing);
  if (!eligibleActor) return;
  if (!ctx.installed('email') || !ctx.command('email.sequence.enroll_for_crm_trigger')) return;
  if (ctx.appEnabled && !(await ctx.appEnabled('email'))) return;

  await ctx.tryRun('email.sequence.enroll_for_crm_trigger', payload, {
    recover: (refusal) =>
      refusal.code === 'COMMAND_NOT_FOUND' || refusal.code === 'MODULE_OFF',
  });
}
