// SPDX-License-Identifier: AGPL-3.0-only
// "Yet to" in the verb check (#12269, the Codex finding of #12249 and the grounding review of #12275). A verb that has not happened yet and is expected can be said in several forms ("have yet to reject", "have not yet
// rejected", "did not reject yet", "still have to reject", "still need to reject", "are still to reject", "have still to reject"). The reading of each form is the check's own and is unchanged (a negation stays a negation:
// "have not yet rejected" is read as "not rejected", "have yet to reject" as a plain reject), so two such forms of one verb used to be called opposite, and a faithful note was refused. The one exception: when BOTH
// clauses are pending forms of the SAME verb they say one thing and are no flip. Everything else keeps the verdict it had: a pending verb against the opposite verb is a flip, a pending verb against a plain
// or negated form of its own verb keeps its old reading. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const o = 'the new supplier contract';
const end = '.';
const pairs: Array<[string, string, string, string]> = [
  ['approve', 'reject', 'approved', 'rejected'],
  ['keep', 'cancel', 'kept', 'cancelled'],
  ['continue', 'stop', 'continued', 'stopped'],
  ['open', 'close', 'opened', 'closed'],
  ['accept', 'refuse', 'accepted', 'refused'],
  ['raise', 'reduce', 'raised', 'reduced'],
  ['confirm', 'deny', 'confirmed', 'denied'],
  ['accept', 'decline', 'accepted', 'declined'],
];
const pending = (v: string, p: string): string[] => [
  `We have yet to ${v} ${o}${end}`,
  `We are yet to ${v} ${o}${end}`,
  `We still have to ${v} ${o}${end}`,
  `We still need to ${v} ${o}${end}`,
  `We are still to ${v} ${o}${end}`,
  `We have still to ${v} ${o}${end}`,
  `We have not yet ${p} ${o}${end}`,
  `We have not ${p} ${o} yet${end}`,
  `We did not ${v} ${o} yet${end}`,
];

const same: Array<[string, string]> = [];
const opposite: Array<[string, string]> = [];
const dev: Array<[string, string]> = [];
for (const [v, w, pv, pw] of pairs) {
  const P = pending(v, pv);
  const Q = pending(w, pw);
  // Two pending forms of the same verb: one thing.
  for (const a of P) for (const b of P) if (a !== b) same.push([a, b]);
  // The pending forms of the two ends of a pair: opposite decisions, a flip, the same form against the same form.
  for (let i = 0; i < P.length; i += 1) {
    opposite.push([P[i] as string, Q[i] as string]);
    opposite.push([Q[i] as string, P[i] as string]);
  }
  // A pending form against the plain or future opposite verb is a flip, as before.
  // ("still need to" keeps its old verdict: the extra word "need" is not one the check sets aside, so the clauses differ.)
  for (const a of P.filter((_, i) => i < 6 && i !== 3)) {
    opposite.push([a, `We ${w} ${o}.`]);
    opposite.push([`We will ${w} ${o}.`, a]);
  }
  // Against its own verb in another reading, or a "never", the check keeps the verdict it had (pinned).
  dev.push([`We have not yet ${pv} ${o}.`, `We ${v} ${o}.`]);
  dev.push([`We have yet to ${v} ${o}${end}`, `We have never ${pv} ${o}.`]);
}

describe('"yet to" forms of one verb are one thing, and nothing else changes (#12269)', () => {
  it('has the rows of the sweep', () => {
    expect(same).toHaveLength(8 * 9 * 8);
    expect(opposite).toHaveLength(8 * (9 * 2 + 5 * 2));
  });
  it('is no flip between two pending forms of the same verb', () => {
    expect(same.filter(([a, b]) => followupNoteTurnsVerb(a, b)).map(([a, b]) => `${a} | ${b}`)).toEqual([]);
  });
  it('is still a flip between a pending form and the opposite verb (pending or plain)', () => {
    expect(opposite.filter(([a, b]) => !followupNoteTurnsVerb(a, b)).map(([a, b]) => `${a} | ${b}`)).toEqual([]);
  });
  it('keeps the reading it had for a pending form against its own verb said plainly or with "never"', () => {
    expect(dev.every(([a, b]) => followupNoteTurnsVerb(a, b))).toBe(true);
  });
  it('keeps the old verdict, a flip, for what only looks like a pending form: not required, never, a prohibition, "cannot", a modal before "not yet", another negation in the clause (the grounding review of #12275)', () => {
    const notes = [
      `We do not have to cancel ${o} yet.`,
      `We should not cancel ${o} yet.`,
      `We shouldn't cancel ${o} yet.`,
      `We will not cancel ${o} yet.`,
      `We will never cancel ${o} yet.`,
      `We cannot cancel ${o} yet.`,
      `We have never yet cancelled ${o}.`,
      `We should not yet cancel ${o}.`,
      `We shouldn't yet cancel ${o}.`,
      `We have not yet had to cancel ${o}.`,
      `We did not really cancel ${o} yet.`,
      // A negated frame around "still have to" / "yet to" is no pending form (the third review of #12275).
      `We don't still have to cancel ${o}.`,
      `We won't still have to cancel ${o}.`,
      `We are not still to cancel ${o}.`,
      `We never have yet to cancel ${o}.`,
      `We are not yet to cancel ${o}.`,
    ];
    for (const decision of [`We still have to cancel ${o}.`, `We have yet to cancel ${o}.`, `We are still to cancel ${o}.`]) {
      for (const note of notes) {
        expect(followupNoteTurnsVerb(decision, note), `${decision} | ${note}`).toBe(true);
        expect(followupNoteTurnsVerb(note, decision), `${note} | ${decision}`).toBe(true);
      }
    }
    // The clause holds another negation word: "not yet ... but we will not": no pending form.
    expect(followupNoteTurnsVerb(`We have yet to cancel ${o}.`, `We have not yet cancelled ${o} but we will not cancel ${o}.`)).toBe(false);
    // The faithful forms, with a bare "not" after do/have, are the pending forms (a flip no more).
    for (const note of [`We did not cancel ${o} yet.`, `We haven't cancelled ${o} yet.`, `We haven't yet cancelled ${o}.`, `We have not yet cancelled ${o}.`]) {
      expect(followupNoteTurnsVerb(`We have yet to cancel ${o}.`, note), note).toBe(false);
    }
  });
  it('keeps the old verdict for an order and a passive: "Do not yet cancel X", "Don\'t cancel X yet", "Do NOT", "DON\'T", "Don\u2019t", "Never yet", "We do not cancel X yet", "yet to be denied" against "not yet denied" (the third Codex review of #12275)', () => {
    // An order has no subject to skip: against a subjectless pending form it is a flip, as on dev, in both directions.
    const orders = [
      `Do not yet cancel ${o}.`,
      `Don't yet cancel ${o}.`,
      `Do not cancel ${o} yet.`,
      `Don't cancel ${o} yet.`,
      `Do NOT cancel ${o} yet.`,
      `DON'T cancel ${o} yet.`,
      `Don\u2019t cancel ${o} yet.`,
      `Don\u2019t yet cancel ${o}.`,
      `Never yet cancel ${o}.`,
    ];
    for (const note of orders) {
      expect(followupNoteTurnsVerb(`Have yet to cancel ${o}.`, note), note).toBe(true);
      expect(followupNoteTurnsVerb(note, `Have yet to cancel ${o}.`), note).toBe(true);
    }
    // A present "do" is no pending aux after a subject either: "We do not cancel X yet" is a flip against every form of the decision with a subject, as on dev.
    for (const decision of [`We still have to cancel ${o}.`, `We have yet to cancel ${o}.`, `We are still to cancel ${o}.`]) {
      for (const note of [`We do not cancel ${o} yet.`, `We do not yet cancel ${o}.`, `We don't cancel ${o} yet.`, `We don't yet cancel ${o}.`]) {
        expect(followupNoteTurnsVerb(decision, note), `${decision} | ${note}`).toBe(true);
        expect(followupNoteTurnsVerb(note, decision), `${note} | ${decision}`).toBe(true);
      }
    }
    // "yet to be denied" says we are the object of the refusal; "not yet denied" says we have not refused: "be" is not skipped, so the passive is no pending form of "deny".
    const passives = [`We have yet to be denied ${o}.`, `We still have to be denied ${o}.`, `We are still to be denied ${o}.`];
    const actives = [`We have not yet denied ${o}.`, `We did not deny ${o} yet.`, `We haven't denied ${o} yet.`];
    for (const passive of passives) {
      for (const active of actives) {
        expect(followupNoteTurnsVerb(passive, active), `${passive} | ${active}`).toBe(true);
        expect(followupNoteTurnsVerb(active, passive), `${active} | ${passive}`).toBe(true);
      }
    }
    // A clause with an elided subject ("Have not yet cancelled X", "Did not cancel X yet") is still a pending form.
    for (const note of [`Have not yet cancelled ${o}.`, `Did not cancel ${o} yet.`, `Haven't cancelled ${o} yet.`]) expect(followupNoteTurnsVerb(`We have yet to cancel ${o}.`, note), note).toBe(false);
  });
  it('needs the forms to say the same verb: "yet to approve" against "yet to reject", and a "yet" elsewhere is no pending form', () => {
    expect(followupNoteTurnsVerb(`We have yet to approve ${o}.`, `We have yet to reject ${o}.`)).toBe(true);
    expect(followupNoteTurnsVerb(`We have not yet approved ${o}.`, `We have not yet rejected ${o}.`)).toBe(true);
    expect(followupNoteTurnsVerb(`Yet we will reject ${o}.`, `We have not rejected ${o} yet.`)).toBe(true);
    expect(followupNoteTurnsVerb(`We have yet to reject ${o}.`, `We have not yet rejected ${o}.`)).toBe(false);
    // A "yet" that is not right before the verb ("do not really approve"), and one that does not end the clause ("... yet now"), make no pending form.
    expect(followupNoteTurnsVerb(`Yet we do not really approve ${o}.`, `We have yet to approve ${o}.`)).toBe(true);
    expect(followupNoteTurnsVerb(`We did not approve ${o} yet now.`, `We have yet to approve ${o}.`)).toBe(true);
  });
});
