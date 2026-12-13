// SPDX-License-Identifier: AGPL-3.0-only
// The outcome list of ludy_kernel.ai_step is defined in two packages that do not depend on each other (#7318):
// AI_STEP_OUTCOMES / AiStepOutcome in @ludy/db (compared with the table's CHECK constraint by check-unions.db.test.ts)
// and AiStepOutcome in @ludy/agent (the meter's per-call step outcome). A type-level check (`pnpm typecheck` enforces it)
// fails if an outcome is added to or removed from only one side.
import type { AiStep, AiStepOutcome as AgentAiStepOutcome } from '@ludy/agent';
import type { AiStepOutcome as DbAiStepOutcome, Database } from '@ludy/db';
import type { Selectable } from 'kysely';
import { describe, expectTypeOf, it } from 'vitest';

describe('ai_step outcomes (#7318)', () => {
  it('keeps the @ludy/agent and @ludy/db outcome unions identical', () => {
    expectTypeOf<AgentAiStepOutcome>().toEqualTypeOf<DbAiStepOutcome>();
    expectTypeOf<AiStep['outcome']>().toEqualTypeOf<DbAiStepOutcome>();
    expectTypeOf<Selectable<Database['ludy_kernel.ai_step']>['outcome']>().toEqualTypeOf<AgentAiStepOutcome>();
  });
});
