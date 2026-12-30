// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assertStorageKey, messengerAttachmentKey, noteAttachmentKey, projectTaskAttachmentKey } from '../src/storage.ts';

const ORG = '01a19b3a-2d5f-773b-a8ba-a1345bd79da7';

describe('noteAttachmentKey (#3561)', () => {
  it('formats notes/<orgId>/<attachmentId> and passes assertStorageKey', () => {
    const id = randomUUID();
    const key = noteAttachmentKey(ORG, id);
    expect(key).toBe(`notes/${ORG}/${id}`);
    expect(() => assertStorageKey(key)).not.toThrow();
  });

  it('refuses malformed, uppercase or traversal paths under notes/', () => {
    const id = randomUUID();
    for (const bad of [
      `notes/bad/${id}`,
      `notes/${ORG}/short`,
      `notes/${ORG}/${id.toUpperCase()}`,
      `notes/${ORG}/../${id}`,
      `notes/${ORG}/${id}/extra`,
      `note/${ORG}/${id}`,
    ]) {
      expect(() => assertStorageKey(bad), bad).toThrow('invalid storage key');
    }
  });
});

describe('projectTaskAttachmentKey (#6340)', () => {
  it('formats projects/<orgId>/<attachmentId> and passes assertStorageKey', () => {
    const id = randomUUID();
    const key = projectTaskAttachmentKey(ORG, id);
    expect(key).toBe(`projects/${ORG}/${id}`);
    expect(() => assertStorageKey(key)).not.toThrow();
  });

  it('refuses malformed, uppercase or traversal paths under projects/', () => {
    const id = randomUUID();
    for (const bad of [
      `projects/bad/${id}`,
      `projects/${ORG}/short`,
      `projects/${ORG}/${id.toUpperCase()}`,
      `projects/${ORG}/../${id}`,
      `projects/${ORG}/${id}/extra`,
      `project/${ORG}/${id}`,
    ]) {
      expect(() => assertStorageKey(bad), bad).toThrow('invalid storage key');
    }
  });
});

describe('messengerAttachmentKey (#13802)', () => {
  it('formats messenger/<orgId>/<attachmentId> and passes assertStorageKey', () => {
    const id = randomUUID();
    const key = messengerAttachmentKey(ORG, id);
    expect(key).toBe(`messenger/${ORG}/${id}`);
    expect(() => assertStorageKey(key)).not.toThrow();
  });

  it('refuses malformed, uppercase or traversal paths under messenger/', () => {
    const id = randomUUID();
    for (const bad of [
      `messenger/bad/${id}`,
      `messenger/${ORG}/short`,
      `messenger/${ORG}/${id.toUpperCase()}`,
      `messenger/${ORG}/../${id}`,
      `messenger/${ORG}/${id}/extra`,
      `messengers/${ORG}/${id}`,
    ]) {
      expect(() => assertStorageKey(bad), bad).toThrow('invalid storage key');
    }
  });
});
