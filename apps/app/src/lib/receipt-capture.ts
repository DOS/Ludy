// SPDX-License-Identifier: AGPL-3.0-only
// The steps of one snapped receipt (#13865), the same as a file dropped on the intake screen: the newest batch of the legal entity (or a new one), the document
// upload, then the item in the batch. Free of React and the API client, so it is tested on its own.
export interface ReceiptIntakeApi {
  batchList: (input: { legalEntityId?: string | undefined }) => Promise<ReadonlyArray<{ id: string }>>;
  batchCreate: (input: { legalEntityId?: string | undefined; label: string }) => Promise<{ id: string }>;
  itemAdd: (input: { batchId: string; fileId: string }) => Promise<unknown>;
  upload: (file: File, legalEntityId?: string) => Promise<{ fileId: string; duplicate?: boolean }>;
}

function isForbidden(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; code?: unknown };
  return e.status === 403 || e.code === 'FORBIDDEN';
}

// 'duplicate' is a photo another member sent before, whose file this person may not attach again; every other failure is thrown.
export async function sendReceiptToIntake(api: ReceiptIntakeApi, file: File, legalEntityId: string | undefined, label: string): Promise<'sent' | 'duplicate'> {
  const batches = await api.batchList({ legalEntityId });
  const batchId = batches[0]?.id ?? (await api.batchCreate({ legalEntityId, label })).id;
  const stored = await api.upload(file, legalEntityId);
  try {
    await api.itemAdd({ batchId, fileId: stored.fileId });
  } catch (err) {
    if (stored.duplicate && isForbidden(err)) return 'duplicate';
    throw err;
  }
  return 'sent';
}
