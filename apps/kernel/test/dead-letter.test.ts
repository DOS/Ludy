// Whose a dead letter is (#1720): the org its key or group was built for and the orgId of its data, or none.
// dead-letter.db.test.ts runs the whole path on PostgreSQL.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { DEAD_LETTER_WORK, deadLetterOrg, takeDeadLetter, type DeadLetter } from '../src/dead-letter.ts';
import { jobGroup, jobKey, keyOrg, systemJobKey } from '../src/job-keys.ts';
import { QUEUES } from '../src/jobs-schema.ts';

const orgA = '0195f0a0-0000-7000-8000-00000000000a';
const orgB = '0195f0a0-0000-7000-8000-00000000000b';

const letter = (over: Partial<DeadLetter> = {}): DeadLetter => ({
  id: randomUUID(),
  data: null,
  singletonKey: null,
  groupId: null,
  sourceName: QUEUES.portalList,
  sourceId: randomUUID(),
  sourceRetryCount: 3,
  ...over,
});

describe('keyOrg (#1720)', () => {
  it('reads back the org of a key or group of the job, and nothing else', () => {
    expect(keyOrg(jobKey(orgA, QUEUES.portalList, 'list-1'), QUEUES.portalList)).toBe(orgA);
    expect(keyOrg(jobGroup(orgB, QUEUES.extract).id, QUEUES.extract)).toBe(orgB);
    // A key of another job, a system key, a key not built by job-keys.ts.
    expect(keyOrg(jobKey(orgA, QUEUES.portalList, 'x'), QUEUES.extract)).toBeNull();
    expect(keyOrg(systemJobKey(QUEUES.inbound, 'blob'), QUEUES.inbound)).toBeNull();
    expect(keyOrg(`${orgA}`, QUEUES.portalList)).toBeNull();
    expect(keyOrg(`${orgA.toUpperCase()}:${QUEUES.portalList}:x`, QUEUES.portalList)).toBeNull();
    expect(keyOrg(null, QUEUES.portalList)).toBeNull();
    expect(keyOrg(jobKey(orgA, QUEUES.portalList, 'x'), 'not a queue')).toBeNull();
  });
});

describe('deadLetterOrg (#1720)', () => {
  it('is worked with the metadata that names its source', () => {
    // Without it every copy has no sourceName and fails as not a dead letter.
    expect(DEAD_LETTER_WORK).toMatchObject({ batchSize: 1, includeMetadata: true });
  });

  it('names the org of an org job from its key, group and data', () => {
    expect(deadLetterOrg(letter({ singletonKey: jobKey(orgA, QUEUES.portalList, 'l'), data: { orgId: orgA, listId: 'l' } }))).toEqual({ orgId: orgA });
    expect(deadLetterOrg(letter({ sourceName: QUEUES.extract, groupId: jobGroup(orgB, QUEUES.extract).id, data: { orgId: orgB } }))).toEqual({ orgId: orgB });
    // A sign-out job carries no orgId in its data; its key names the org.
    expect(deadLetterOrg(letter({ sourceName: QUEUES.signOut, singletonKey: jobKey(orgA, QUEUES.signOut, 's:local'), data: { subject: 'x' } }))).toEqual({ orgId: orgA });
    expect(deadLetterOrg(letter({ data: { orgId: orgB } }))).toEqual({ orgId: orgB });
  });

  it('names no org for a job of no org', () => {
    expect(deadLetterOrg(letter({ sourceName: QUEUES.retention }))).toEqual({ orgId: null, reason: 'system' });
    expect(deadLetterOrg(letter({ sourceName: QUEUES.inbound, singletonKey: systemJobKey(QUEUES.inbound, 'blob'), data: { blobId: 'blob' } }))).toEqual({ orgId: null, reason: 'system' });
  });

  it('names no org when the key, group and data disagree, or the data names no org id', () => {
    expect(deadLetterOrg(letter({ singletonKey: jobKey(orgA, QUEUES.portalList, 'l'), data: { orgId: orgB } }))).toEqual({ orgId: null, reason: 'conflict' });
    expect(deadLetterOrg(letter({ singletonKey: jobKey(orgA, QUEUES.portalList, 'l'), groupId: jobGroup(orgB, QUEUES.portalList).id }))).toEqual({ orgId: null, reason: 'conflict' });
    expect(deadLetterOrg(letter({ singletonKey: jobKey(orgA, QUEUES.portalList, 'l'), data: { orgId: 'system' } }))).toEqual({ orgId: null, reason: 'conflict' });
    expect(deadLetterOrg(letter({ data: { orgId: 42 } }))).toEqual({ orgId: null, reason: 'conflict' });
  });

  it('takes only copies pg-boss made', () => {
    expect(deadLetterOrg(letter({ sourceName: null, data: { orgId: orgA } }))).toEqual({ orgId: null, reason: 'no_source' });
    expect(deadLetterOrg(letter({ sourceId: null, data: { orgId: orgA } }))).toEqual({ orgId: null, reason: 'no_source' });
    expect(deadLetterOrg(letter({ sourceName: 'Not A Queue', data: { orgId: orgA } }))).toEqual({ orgId: null, reason: 'no_source' });
  });
});

describe('takeDeadLetter for hr-cv-extract (#4446)', () => {
  const cvJobId = randomUUID();
  const cvLetter = (): DeadLetter =>
    letter({
      sourceName: QUEUES.hrCvExtract,
      singletonKey: jobKey(orgA, QUEUES.hrCvExtract, cvJobId),
      data: { orgId: orgA, jobId: cvJobId },
    });

  it('rethrows transient hr.recruiting.cv_extract.complete failures so DEAD_LETTER_WORK retries idempotently', async () => {
    const execute = vi.fn(async (command: string, _input?: unknown, _opts?: unknown) => {
      if (command === 'kernel.job.dead_letter') return { raised: true, failures: 1 };
      throw new Error('db connection reset');
    });
    const fakeRuntime = { execute } as unknown as Runtime;
    await expect(takeDeadLetter(fakeRuntime, cvLetter())).rejects.toThrow('db connection reset');
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]?.[2]).toMatchObject({ idempotencyKey: expect.stringMatching(/^dead-letter:/) });
  });

  it('warns and swallows only MODULE_OFF, FORBIDDEN, or 404 when completing dead-lettered CV job', async () => {
    for (const err of [
      new DomainError('MODULE_OFF', 404, 'Module off'),
      new DomainError('FORBIDDEN', 403, 'Org closed'),
      new DomainError('NOT_FOUND', 404, 'Missing'),
    ]) {
      const execute = vi.fn(async (command: string) => {
        if (command === 'kernel.job.dead_letter') return { raised: false, failures: 2 };
        throw err;
      });
      const fakeRuntime = { execute } as unknown as Runtime;
      await expect(takeDeadLetter(fakeRuntime, cvLetter())).resolves.toBe('counted');
    }
  });
});

describe('takeDeadLetter for sign docx_convert (#4721)', () => {
  const docxJobId = randomUUID();
  const docxLetter = (): DeadLetter =>
    letter({
      sourceName: QUEUES.signPdfInspect,
      singletonKey: jobKey(orgA, QUEUES.signPdfInspect, `docx-${docxJobId}`),
      data: { orgId: orgA, targetKind: 'docx_convert', jobId: docxJobId },
    });

  it('records failed sign.docx_convert.complete on dead-lettered docx_convert job and rethrows transient DB errors', async () => {
    const execute = vi.fn(async (command: string, input?: unknown) => {
      if (command === 'kernel.job.dead_letter') return { raised: true, failures: 1 };
      expect(command).toBe('sign.docx_convert.complete');
      expect(input).toMatchObject({ jobId: docxJobId, ok: false, pdfSha256: null, errorCode: 'SIGN_DOCX_CONVERT_FAILED' });
      return { ok: true };
    });
    const fakeRuntime = { execute } as unknown as Runtime;
    await expect(takeDeadLetter(fakeRuntime, docxLetter())).resolves.toBe('raised');

    const failRuntime = {
      execute: vi.fn(async (command: string) => {
        if (command === 'kernel.job.dead_letter') return { raised: true, failures: 1 };
        throw new Error('transient db outage');
      }),
    } as unknown as Runtime;
    await expect(takeDeadLetter(failRuntime, docxLetter())).rejects.toThrow('transient db outage');
  });
});

describe('takeDeadLetter for meetings-transcript-extract (#7688)', () => {
  const extractJobId = randomUUID();
  const extractLetter = (): DeadLetter =>
    letter({
      sourceName: QUEUES.meetingsTranscriptExtract,
      singletonKey: jobKey(orgA, QUEUES.meetingsTranscriptExtract, extractJobId),
      data: { orgId: orgA, jobId: extractJobId, kind: 'docx' },
    });

  it('ends the dead-lettered job as failed with a typed code, and rethrows a transient error so the dead letter retries', async () => {
    const execute = vi.fn(async (command: string, input?: unknown) => {
      if (command === 'kernel.job.dead_letter') return { raised: true, failures: 1 };
      expect(command).toBe('meetings.transcript_extract.complete');
      expect(input).toEqual({ jobId: extractJobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_FAILED' });
      return { ok: true };
    });
    await expect(takeDeadLetter({ execute } as unknown as Runtime, extractLetter())).resolves.toBe('raised');
    const failRuntime = {
      execute: vi.fn(async (command: string) => {
        if (command === 'kernel.job.dead_letter') return { raised: true, failures: 1 };
        throw new Error('db connection reset');
      }),
    } as unknown as Runtime;
    await expect(takeDeadLetter(failRuntime, extractLetter())).rejects.toThrow('db connection reset');
  });

  it('swallows only MODULE_OFF, FORBIDDEN and 404 when the module was switched off or the org closed meanwhile', async () => {
    for (const err of [new DomainError('MODULE_OFF', 404, 'Module off'), new DomainError('FORBIDDEN', 403, 'Org closed'), new DomainError('NOT_FOUND', 404, 'Missing')]) {
      const execute = vi.fn(async (command: string) => {
        if (command === 'kernel.job.dead_letter') return { raised: false, failures: 2 };
        throw err;
      });
      await expect(takeDeadLetter({ execute } as unknown as Runtime, extractLetter())).resolves.toBe('counted');
    }
  });
});

describe('takeDeadLetter for finance-closing-dossier-pdf (#13539)', () => {
  const dossierJobId = randomUUID();
  const dossierLetter = (): DeadLetter =>
    letter({
      sourceName: QUEUES.closingDossierPdf,
      singletonKey: jobKey(orgA, QUEUES.closingDossierPdf, dossierJobId),
      data: { orgId: orgA, targetKind: 'closing_dossier_pdf', jobId: dossierJobId, period: '2026-11', legalEntityId: orgA },
    });

  it('marks the dead-lettered dossier job failed with CLOSING_DOSSIER_PDF_FAILED', async () => {
    const execute = vi.fn(async (command: string, input?: unknown) => {
      if (command === 'kernel.job.dead_letter') return { raised: true, failures: 1 };
      expect(command).toBe('finance.closing_dossier.complete');
      expect(input).toEqual({
        jobId: dossierJobId,
        ok: false,
        storageKey: null,
        generation: null,
        sha256: null,
        pageCount: null,
        bytes: null,
        payloadSha256: null,
        errorCode: 'CLOSING_DOSSIER_PDF_FAILED',
      });
      return { ok: true };
    });
    await expect(takeDeadLetter({ execute } as unknown as Runtime, dossierLetter())).resolves.toBe('raised');
  });
});

describe('takeDeadLetter for conversation hide (#2331 item 6)', () => {
  const messageId = randomUUID();
  const connectionId = randomUUID();

  it('records only the dead-letter Inbox item and leaves settling hide_request to sweepStaleHides', async () => {
    const execute = vi.fn(async (command: string) => {
      expect(command).toBe('kernel.job.dead_letter');
      return { raised: true, failures: 1 };
    });
    await expect(
      takeDeadLetter(
        { execute } as unknown as Runtime,
        letter({
          sourceName: QUEUES.conversationsReply,
          singletonKey: jobKey(orgA, QUEUES.conversationsReply, `hide:${messageId}:${randomUUID()}`),
          data: { orgId: orgA, messageId, connectionId, action: 'hide', hideAttempt: 2 },
        }),
      ),
    ).resolves.toBe('raised');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
