// SPDX-License-Identifier: AGPL-3.0-only
// What a finance `explain` handler does around its report (#8226, #8356). The note is asked of the model from the figures the report reads in the member's own context; with no model configured or with the
// finance AI kill switch engaged there is no note to ask for, so the report is not read at all, and the one check the read made on the way (the legal entity the member may read, finance.explain.access) is
// still made, so a refusal is the same as before and the answer is the same `off` the explain function gives with no reader. With a model and no kill switch active, the report is read once and handed to the
// explain function, which keeps its own text for the same figures and takes the AI budget ticket before any call.
export interface KillSwitchQueryRuntime<Ctx> {
  query: (name: string, input: unknown, ctx: Ctx) => Promise<unknown>;
}

export async function isFinanceAiStopped<Ctx>(
  runtime: KillSwitchQueryRuntime<Ctx>,
  ctx: Ctx,
): Promise<boolean> {
  const result = (await runtime.query('finance.ly_ops.kill_switch.check', {}, ctx)) as { stopped?: boolean } | null | undefined;
  return Boolean(result?.stopped);
}

export async function withKillSwitchOff<Ai extends { reader: unknown | null }, Ctx>(
  runtime: KillSwitchQueryRuntime<Ctx>,
  ctx: Ctx,
  ai: Ai,
): Promise<Ai> {
  if (!ai.reader) return ai;
  if (await isFinanceAiStopped(runtime, ctx)) {
    return { ...ai, reader: null };
  }
  return ai;
}

export interface ExplainGuardInput<Facts, Answer, Ctx> {
  runtime: KillSwitchQueryRuntime<Ctx>;
  // The caller's context as the report would be read with: the actor and the org.
  ctx: Ctx;
  // Whether a model reader is configured for this note.
  hasReader: boolean;
  legalEntityId: string | undefined;
  // What the explain function answers with no reader (checked against the function itself in finance-explain-guard.test.ts, so the two cannot drift).
  off: Answer;
  read: () => Promise<Facts>;
  explain: (facts: Facts) => Promise<Answer>;
}

export async function explainOrOff<Facts, Answer, Ctx>(args: ExplainGuardInput<Facts, Answer, Ctx>): Promise<Answer> {
  if (!args.hasReader) {
    await args.runtime.query('finance.explain.access', args.legalEntityId === undefined ? {} : { legalEntityId: args.legalEntityId }, args.ctx);
    return args.off;
  }
  if (await isFinanceAiStopped(args.runtime, args.ctx)) {
    await args.runtime.query('finance.explain.access', args.legalEntityId === undefined ? {} : { legalEntityId: args.legalEntityId }, args.ctx);
    return args.off;
  }
  const facts = await args.read();
  if (await isFinanceAiStopped(args.runtime, args.ctx)) {
    return args.off;
  }
  return args.explain(facts);
}
