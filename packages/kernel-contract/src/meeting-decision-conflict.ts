// SPDX-License-Identifier: AGPL-3.0-only
// A decision that contradicts an earlier one of the same series (#6097, proposal 5 of the research round on #932). When the recorder is about to publish, the recorder's own Vy compares the decisions
// of the DRAFT with the PUBLISHED decisions of the earlier meetings of the same series that the recorder may read (at most DECISION_CONFLICT_EARLIER_MAX lines), and shows up to DECISION_CONFLICT_MAX
// possible conflicts, each naming both lines. The recorder decides: nothing is sent to anyone, nothing blocks the publish, and no answer is stored (the run's result row holds counts only). The checks that
// decide what shows are code (packages/agent member-vy/meeting-decision-conflict.ts); this file holds the shapes both sides share. A conflict carries the two lines as written, copied by code from what was
// read, never the model's rewording of them; the model's own words are one capped line (`why`). There is no field for a person, tone or judgment.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const DECISION_CONFLICT_MAX = 3;
// The earlier published decisions given to the model, and the draft's.
export const DECISION_CONFLICT_EARLIER_MAX = 40;
export const DECISION_CONFLICT_DRAFT_MAX = 20;
export const DECISION_CONFLICT_LINE_MAX = 500;
export const DECISION_CONFLICT_WHY_MAX = 200;
export const DECISION_CONFLICT_STATES = ['listed', 'none', 'failed'] as const;

// What the module reads for one draft: the draft's decisions (the recorder's own draft) and the published decisions of the series' earlier meetings that the caller reads, newest meeting first. A line is
// what the recorder or the meeting's readers already read; the meeting id is only for a link to a meeting the caller reads.
export const zDecisionConflictFacts = z.strictObject({
  draft: z.array(z.string().min(1).max(DECISION_CONFLICT_LINE_MAX)).max(DECISION_CONFLICT_DRAFT_MAX),
  earlier: z
    .array(z.strictObject({ meetingId: zId, heldOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), text: z.string().min(1).max(DECISION_CONFLICT_LINE_MAX) }))
    .max(DECISION_CONFLICT_EARLIER_MAX),
});
export type DecisionConflictFacts = z.infer<typeof zDecisionConflictFacts>;

const zConflict = z.strictObject({
  // The draft's decision and the earlier one, as written.
  draft: z.string().min(1).max(DECISION_CONFLICT_LINE_MAX),
  earlier: z.string().min(1).max(DECISION_CONFLICT_LINE_MAX),
  earlierMeetingId: zId,
  earlierHeldOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  // One plain line in the model's words saying how they differ: capped and checked, never a name or a judgment.
  why: z.string().min(1).max(DECISION_CONFLICT_WHY_MAX),
});
export const zDecisionConflictAnswer = z.strictObject({
  state: z.enum(DECISION_CONFLICT_STATES),
  // The fixed code of a failure, a name and never the model's or the provider's words.
  errorCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .nullable(),
  conflicts: z.array(zConflict).max(DECISION_CONFLICT_MAX),
  // How many proposed conflicts code removed (a count, never the text).
  dropped: z.number().int().min(0).max(1000),
});
export type DecisionConflictAnswer = z.infer<typeof zDecisionConflictAnswer>;
export type DecisionConflict = z.infer<typeof zConflict>;
