// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab, the module's side (#8899, plan docs/plan/meetings.md). The caller's own Vy picks at most five of the open action items the caller already reads. It reads no private Vy
// result row and writes nothing of its own: the rows are read by the route as the caller through the existing `meetings.action_item.open_list` (row security, the tab's filters, the list's own order, the first 50),
// the rows that hold a contact detail are left out by code before the model is called, and the start of a pick is the member's own click.
//
// meetings.open_focus.status  whether Vy may pick now (the same switches as asking across meetings). The code-built order works with AI off, so the button shows either way and this answer only says which one it gets.
// meetings.open_focus.start   starts the member's own Vy run for one pick (the kernel's run.start checks vy.use, the kill switches and the budget).
// The model call, the checks of its picks and the counts-only result row are in apps/kernel (member-vy-ports.ts) and packages/agent (member-vy/meeting-open-focus.ts).
import { randomUUID } from 'node:crypto';
import { zAskStarted, zBriefEmpty, zOpenFocusStatus, type OpenFocusStatus } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, userOf } from './transcript.ts';

export const OPEN_FOCUS_FEATURE = 'meetings.open_focus';

// Whether Vy may pick now: the deployment's switch, the member's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget of the org or the module. The kernel's
// run.start decides again at the click, so this is the answer for the route, not the gate. No figure for the cost is given: the button does not show one.
export const openFocusStatus = defineQuery({
  name: 'meetings.open_focus.status',
  input: zBriefEmpty,
  access: ROLES,
  handler: async (ctx): Promise<OpenFocusStatus> => {
    userOf(ctx.actor);
    const reason = await vyReason(ctx);
    return zOpenFocusStatus.parse({ enabled: reason === null, reason, estimate: null });
  },
});

// Starts the member's own Vy run for one pick: any member with the deployment's switch on. The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and the budget,
// makes the member's Vy and this run, and binds the run to a fresh subject ('meetings.open_focus' and an id no screen sees). Nothing is read or sent here, and the run's result row will hold counts only (the route
// stores them), never a title or a reason.
export const openFocusStart = defineCommand({
  name: 'meetings.open_focus.start',
  input: zBriefEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('OPEN_FOCUS_OFF', 422, 'Vy picking what to do first is not turned on here');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: OPEN_FOCUS_FEATURE, subjectType: OPEN_FOCUS_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const openFocusCommands = [openFocusStart];
export const openFocusQueries = [openFocusStatus];
