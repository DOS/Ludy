// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Clone for New Counterparty fail-closed signer matching and
// mid-swap rollback (#8113, Batch 46 review follow-ups on Slice 54 #8070):
//   - ambiguous identity matches return null instead of an arbitrary pick
//   - identity-bearing signers missing from the clone never fall back to position
//   - identity-less signers still match by a unique routing step
//   - a refused setFields rolls back the newly added signer, best effort; an
//     unknown outcome (network error, 5xx) keeps it so no fields are deleted
import { describe, expect, it, vi } from 'vitest';
import {
  matchClonedSignerId,
  swapClonedSigner,
  type CloneSignerSwapApi,
  type SignCloneFieldLike,
} from '../src/lib/sign-clone-remap.ts';

function signer(
  id: string,
  routingOrder: number,
  name: string,
  extra: { email?: string; phone?: string; roleLabel?: string | null; signerRole?: string } = {},
) {
  return {
    id,
    routingOrder,
    signerRole: extra.signerRole ?? 'signer',
    name,
    email: extra.email ?? `${id}@example.com`,
    phone: extra.phone ?? '+84 901 234 56',
    roleLabel: extra.roleLabel ?? null,
  };
}

function field(id: string, signerId: string): SignCloneFieldLike {
  return {
    documentId: 'doc-1',
    signerId,
    fieldKey: id,
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.3,
    hNorm: 0.05,
    label: id,
    required: true,
    proposedByAi: false,
  };
}

describe('matchClonedSignerId fails closed (#8113)', () => {
  it('returns null when two cloned signers share the source identity tuple', () => {
    const shared = { email: 'same@example.com' };
    const orig = [signer('orig-a', 1, 'Nguyen Van An', shared), signer('orig-b', 1, 'Nguyen Van An', shared)];
    const cloned = [
      { ...signer('clone-b', 1, 'Nguyen Van An', shared) },
      { ...signer('clone-a', 1, 'Nguyen Van An', shared) },
    ];
    expect(matchClonedSignerId(orig, cloned, 'orig-a')).toBeNull();
    expect(matchClonedSignerId(orig, cloned, 'orig-b')).toBeNull();
  });

  it('returns null for a duplicate identity even when only one original carries it', () => {
    const shared = { email: 'same@example.com' };
    const orig = [signer('orig-a', 1, 'Nguyen Van An', shared)];
    const cloned = [signer('clone-1', 1, 'Nguyen Van An', shared), signer('clone-2', 1, 'Nguyen Van An', shared)];
    expect(matchClonedSignerId(orig, cloned, 'orig-a')).toBeNull();
  });

  it('breaks a duplicate identity tie only on a unique role label', () => {
    const shared = { email: 'same@example.com' };
    const orig = [
      signer('orig-party', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bên A' }),
      signer('orig-guarantor', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bảo lãnh' }),
    ];
    const cloned = [
      signer('clone-guarantor', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bảo lãnh' }),
      signer('clone-party', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bên A' }),
    ];
    expect(matchClonedSignerId(orig, cloned, 'orig-party')).toBe('clone-party');
    expect(matchClonedSignerId(orig, cloned, 'orig-guarantor')).toBe('clone-guarantor');

    const sameLabelOrig = [
      signer('orig-1', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bên A' }),
      signer('orig-2', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bên A' }),
    ];
    const sameLabelCloned = [
      signer('clone-1', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bên A' }),
      signer('clone-2', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bên A' }),
    ];
    expect(matchClonedSignerId(sameLabelOrig, sameLabelCloned, 'orig-1')).toBeNull();
  });

  it('returns null when a shared-identity source signer was removed before the clone was read', () => {
    const shared = { email: 'same@example.com' };
    const orig = [
      signer('orig-party', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bên A' }),
      signer('orig-guarantor', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bảo lãnh' }),
    ];
    // orig-party was removed concurrently: only the guarantor copy exists, and it
    // must never receive the new counterparty's swap.
    const cloned = [signer('clone-guarantor', 1, 'Nguyen Van An', { ...shared, roleLabel: 'Bảo lãnh' })];
    expect(matchClonedSignerId(orig, cloned, 'orig-party')).toBeNull();
    expect(matchClonedSignerId(orig, cloned, 'orig-guarantor')).toBe('clone-guarantor');

    const unlabeledOrig = [
      signer('orig-1', 1, 'Nguyen Van An', shared),
      signer('orig-2', 1, 'Nguyen Van An', shared),
    ];
    const oneLeft = [signer('clone-2', 1, 'Nguyen Van An', shared)];
    expect(matchClonedSignerId(unlabeledOrig, oneLeft, 'orig-1')).toBeNull();
  });

  it('still matches the single identity candidate left after earlier matches are excluded', () => {
    const orig = [signer('orig-a', 1, 'Nguyen Van An'), signer('orig-b', 1, 'Tran Thi Bich')];
    const cloned = [
      { ...signer('clone-b', 1, 'Tran Thi Bich'), email: 'orig-b@example.com' },
      { ...signer('clone-a', 1, 'Nguyen Van An'), email: 'orig-a@example.com' },
    ];
    expect(matchClonedSignerId(orig, cloned, 'orig-a', new Set(['clone-b']))).toBe('clone-a');
    expect(matchClonedSignerId(orig, cloned, 'orig-a', new Set(['clone-a']))).toBeNull();
  });

  it('returns null for an identity-bearing signer missing from the clone instead of a positional swap', () => {
    const orig = [signer('orig-a', 1, 'Nguyen Van An'), signer('orig-b', 2, 'Tran Thi Bich')];
    // orig-a was removed concurrently before the duplicate was read: only orig-b's
    // copy exists, and position 0 of the clone now points at the wrong person.
    const cloned = [{ ...signer('clone-b', 2, 'Tran Thi Bich'), email: 'orig-b@example.com' }];
    expect(matchClonedSignerId(orig, cloned, 'orig-a')).toBeNull();
    expect(matchClonedSignerId(orig, cloned, 'orig-b')).toBe('clone-b');
  });

  it('matches identity-less signers by a unique routing step only', () => {
    const orig = [
      { id: 'orig-2', routingOrder: 2 },
      { id: 'orig-1', routingOrder: 1 },
    ];
    const cloned = [
      { id: 'clone-1', routingOrder: 1 },
      { id: 'clone-2', routingOrder: 2 },
    ];
    expect(matchClonedSignerId(orig, cloned, 'orig-1')).toBe('clone-1');
    expect(matchClonedSignerId(orig, cloned, 'orig-2')).toBe('clone-2');
    expect(matchClonedSignerId(orig, cloned, 'orig-1', new Set(['clone-1']))).toBeNull();

    const parallelOrig = [
      { id: 'orig-x', routingOrder: 1 },
      { id: 'orig-y', routingOrder: 1 },
    ];
    const parallelCloned = [
      { id: 'clone-y', routingOrder: 1 },
      { id: 'clone-x', routingOrder: 1 },
    ];
    expect(matchClonedSignerId(parallelOrig, parallelCloned, 'orig-x')).toBeNull();

    const shiftedCloned = [{ id: 'clone-3', routingOrder: 3 }];
    expect(matchClonedSignerId([{ id: 'orig-1', routingOrder: 1 }], shiftedCloned, 'orig-1')).toBeNull();
  });
});

function refusal(code: string, status = 409): Error {
  return Object.assign(new Error(code), { code, status });
}

function makeApi(overrides: Partial<CloneSignerSwapApi> = {}) {
  const api = {
    setFields: vi.fn<CloneSignerSwapApi['setFields']>(() => Promise.resolve({})),
    removeSigner: vi.fn<CloneSignerSwapApi['removeSigner']>(() => Promise.resolve({})),
    getEnvelope: vi.fn<CloneSignerSwapApi['getEnvelope']>(() =>
      Promise.resolve({ fields: [{ signerId: 'clone-old' }] }),
    ),
  };
  return Object.assign(api, overrides) as typeof api;
}

describe('swapClonedSigner rollback (#8113)', () => {
  const fields = [field('sig_a', 'clone-old'), field('sig_b', 'clone-other')];

  it('adds, moves fields, then removes the old signer on success', async () => {
    const api = makeApi();
    const next = await swapClonedSigner({
      api,
      envelopeId: 'dup-1',
      oldClonedSignerId: 'clone-old',
      currentFields: fields,
      addNewSigner: () => Promise.resolve({ signerId: 'new-1' }),
    });
    expect(api.setFields).toHaveBeenCalledTimes(1);
    const [setEnvelopeId, sentFields] = api.setFields.mock.calls[0] ?? [];
    expect(setEnvelopeId).toBe('dup-1');
    expect(sentFields?.map((f) => f.signerId)).toEqual(['new-1', 'clone-other']);
    expect(next.map((f) => f.signerId)).toEqual(['new-1', 'clone-other']);
    expect(api.removeSigner).toHaveBeenCalledTimes(1);
    expect(api.removeSigner).toHaveBeenCalledWith('dup-1', 'clone-old');
    // The old signer is removed only after the field write resolved.
    const setOrder = api.setFields.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const removeOrder = api.removeSigner.mock.invocationCallOrder[0] ?? 0;
    expect(removeOrder).toBeGreaterThan(setOrder);
  });

  it('removes the newly added signer when setFields is refused and rethrows the original error', async () => {
    const failure = refusal('SIGN_FIELD_INVALID', 422);
    const api = makeApi({ setFields: vi.fn(() => Promise.reject(failure)) });
    await expect(
      swapClonedSigner({
        api,
        envelopeId: 'dup-1',
        oldClonedSignerId: 'clone-old',
        currentFields: fields,
        addNewSigner: () => Promise.resolve({ signerId: 'new-1' }),
      }),
    ).rejects.toBe(failure);
    expect(api.getEnvelope).toHaveBeenCalledWith('dup-1');
    expect(api.removeSigner).toHaveBeenCalledTimes(1);
    expect(api.removeSigner).toHaveBeenCalledWith('dup-1', 'new-1', { onlyIfNoFields: true });
    expect(api.removeSigner).not.toHaveBeenCalledWith('dup-1', 'clone-old');
  });

  it('still rethrows the setFields error when the rollback removeSigner fails', async () => {
    const failure = refusal('SIGN_FIELD_INVALID');
    const api = makeApi({
      setFields: vi.fn(() => Promise.reject(failure)),
      removeSigner: vi.fn(() => Promise.reject(new Error('REMOVE_FAILED'))),
    });
    await expect(
      swapClonedSigner({
        api,
        envelopeId: 'dup-1',
        oldClonedSignerId: 'clone-old',
        currentFields: fields,
        addNewSigner: () => Promise.resolve({ signerId: 'new-1' }),
      }),
    ).rejects.toBe(failure);
    expect(api.removeSigner).toHaveBeenCalledWith('dup-1', 'new-1', { onlyIfNoFields: true });
  });

  it('keeps the new signer when the refused write still shows fields on it, so no fields are deleted', async () => {
    const failure = refusal('SIGN_FIELD_INVALID');
    const api = makeApi({
      setFields: vi.fn(() => Promise.reject(failure)),
      getEnvelope: vi.fn(() => Promise.resolve({ fields: [{ signerId: 'new-1' }] })),
    });
    await expect(
      swapClonedSigner({
        api,
        envelopeId: 'dup-1',
        oldClonedSignerId: 'clone-old',
        currentFields: fields,
        addNewSigner: () => Promise.resolve({ signerId: 'new-1' }),
      }),
    ).rejects.toBe(failure);
    expect(api.removeSigner).not.toHaveBeenCalled();
  });

  it('keeps the new signer when the write outcome is unknown (network error or 5xx)', async () => {
    for (const failure of [new TypeError('Failed to fetch'), refusal('INTERNAL', 503)]) {
      const api = makeApi({ setFields: vi.fn(() => Promise.reject(failure)) });
      await expect(
        swapClonedSigner({
          api,
          envelopeId: 'dup-1',
          oldClonedSignerId: 'clone-old',
          currentFields: fields,
          addNewSigner: () => Promise.resolve({ signerId: 'new-1' }),
        }),
      ).rejects.toBe(failure);
      expect(api.getEnvelope).not.toHaveBeenCalled();
      expect(api.removeSigner).not.toHaveBeenCalled();
    }
  });

  it('skips the rollback removal when the draft cannot be re-read', async () => {
    const failure = refusal('SIGN_FIELD_INVALID');
    const api = makeApi({
      setFields: vi.fn(() => Promise.reject(failure)),
      getEnvelope: vi.fn(() => Promise.reject(new Error('READ_FAILED'))),
    });
    await expect(
      swapClonedSigner({
        api,
        envelopeId: 'dup-1',
        oldClonedSignerId: 'clone-old',
        currentFields: fields,
        addNewSigner: () => Promise.resolve({ signerId: 'new-1' }),
      }),
    ).rejects.toBe(failure);
    expect(api.removeSigner).not.toHaveBeenCalled();
  });

  it('does not touch fields or roll back when addSigner itself fails', async () => {
    const api = makeApi();
    await expect(
      swapClonedSigner({
        api,
        envelopeId: 'dup-1',
        oldClonedSignerId: 'clone-old',
        currentFields: fields,
        addNewSigner: () => Promise.reject(new Error('ADD_FAILED')),
      }),
    ).rejects.toThrow('ADD_FAILED');
    expect(api.setFields).not.toHaveBeenCalled();
    expect(api.removeSigner).not.toHaveBeenCalled();
  });
});
