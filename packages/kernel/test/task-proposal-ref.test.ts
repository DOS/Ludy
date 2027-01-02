// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for extractTaskProposalRefId (#14146): direct kernel.proposal refs
// and Flow-created nested source_ref.ref proposal links.
import { describe, expect, it } from 'vitest';
import { extractTaskProposalRefId } from '../src/agents.ts';

const PROPOSAL_ID = '00000000-0000-4000-8000-000000000101';
const FLOW_ID = '00000000-0000-4000-8000-000000000202';
const FLOW_RUN_ID = '00000000-0000-4000-8000-000000000303';
const USER_ID = '00000000-0000-4000-8000-000000000404';

describe('extractTaskProposalRefId (#14146)', () => {
  it('resolves top-level kernel.proposal refs', () => {
    expect(extractTaskProposalRefId({ type: 'kernel.proposal', id: PROPOSAL_ID })).toBe(PROPOSAL_ID);
  });

  it('resolves nested kernel.proposal refs inside kernel.automation_flow source_ref', () => {
    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        flowId: FLOW_ID,
        flowRunId: FLOW_RUN_ID,
        actingUserId: USER_ID,
        ref: { type: 'kernel.proposal', id: PROPOSAL_ID },
      }),
    ).toBe(PROPOSAL_ID);

    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        flowId: FLOW_ID,
        flowRunId: FLOW_RUN_ID,
        ref: { type: 'kernel.proposal', id: PROPOSAL_ID },
      }),
    ).toBe(PROPOSAL_ID);
  });

  it('rejects non-flow wrappers, missing flow metadata, wrong nested types, invalid UUIDs, and malformed values', () => {
    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        ref: { type: 'kernel.proposal', id: PROPOSAL_ID },
      }),
    ).toBeNull();
    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        flowId: FLOW_ID,
        ref: { type: 'kernel.proposal', id: PROPOSAL_ID },
      }),
    ).toBeNull();
    expect(
      extractTaskProposalRefId({
        type: 'other.wrapper',
        flowId: FLOW_ID,
        flowRunId: FLOW_RUN_ID,
        ref: { type: 'kernel.proposal', id: PROPOSAL_ID },
      }),
    ).toBeNull();
    expect(
      extractTaskProposalRefId({
        ref: { type: 'kernel.proposal', id: PROPOSAL_ID },
      }),
    ).toBeNull();
    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        flowId: FLOW_ID,
        flowRunId: FLOW_RUN_ID,
        ref: { type: 'crm.deal', id: PROPOSAL_ID },
      }),
    ).toBeNull();
    expect(extractTaskProposalRefId({ type: 'kernel.proposal', id: 'not-a-uuid' })).toBeNull();
    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        flowId: FLOW_ID,
        flowRunId: FLOW_RUN_ID,
        ref: { type: 'kernel.proposal', id: 'not-a-uuid' },
      }),
    ).toBeNull();
    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        flowId: FLOW_ID,
        flowRunId: FLOW_RUN_ID,
        ref: null,
      }),
    ).toBeNull();
    expect(
      extractTaskProposalRefId({
        type: 'kernel.automation_flow',
        flowId: FLOW_ID,
        flowRunId: FLOW_RUN_ID,
        ref: [],
      }),
    ).toBeNull();
    expect(extractTaskProposalRefId(null)).toBeNull();
    expect(extractTaskProposalRefId(undefined)).toBeNull();
    expect(extractTaskProposalRefId('kernel.proposal')).toBeNull();
    expect(extractTaskProposalRefId([])).toBeNull();
    expect(extractTaskProposalRefId({})).toBeNull();
  });
});
