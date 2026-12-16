// SPDX-License-Identifier: AGPL-3.0-only
// Verifies caller-supplied optional idempotencyKey forwarding on notes.create, notes.todos.create,
// and notes.todos.acceptSuggestions RPC routes (#9410).
import { describe, expect, it, vi } from 'vitest';
import type { Runtime } from '@ludy/kernel-runtime';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const NOTE_ID = '33333333-3333-4333-8333-333333333333';
const TODO_ID = '44444444-4444-4444-8444-444444444444';
const KEY_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const KEY_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const KEY_3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';

const CONTEXT: RpcContext = {
  orgSlug: 'test-org',
  user: {
    userId: USER_ID,
    email: 'member@example.com',
    name: 'Test Member',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

function setupHarness() {
  const execute = vi.fn(async (name: string) => {
    if (name === 'notes.note.create') return { noteId: NOTE_ID, revision: 1 };
    if (name === 'notes.todo.create') return { todoId: TODO_ID, revision: 1 };
    if (name === 'notes.todo.accept_suggestions') return { noteId: NOTE_ID, created: 1, todoIds: [TODO_ID] };
    throw new Error(`Unexpected command: ${name}`);
  });

  const runtime = {
    installed: (mod: string) => mod === 'notes',
    forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'member' }]),
    execute,
  } as unknown as Runtime;

  const handler = createRpcHandler(runtime);

  async function callRpc(path: string, input: unknown) {
    const req = new Request(`http://localhost/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: CONTEXT });
    if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
    return matched.response;
  }

  return { callRpc, execute };
}

describe('notes & todos optional idempotencyKey RPC forwarding (#9410)', () => {
  it('strips idempotencyKey from command input and forwards it to runtime.execute options', async () => {
    const { callRpc, execute } = setupHarness();

    const rNote = await callRpc('notes/create', {
      title: 'Meeting Notes',
      body: 'Summary',
      visibility: 'private',
      idempotencyKey: KEY_1,
    });
    expect(rNote.status).toBe(200);
    expect(execute).toHaveBeenNthCalledWith(
      1,
      'notes.note.create',
      expect.not.objectContaining({ idempotencyKey: expect.anything() }),
      expect.objectContaining({ orgId: ORG_ID, idempotencyKey: KEY_1 }),
    );

    const rTodo = await callRpc('notes/todos/create', {
      title: 'Send recap',
      sourceNoteId: NOTE_ID,
      idempotencyKey: KEY_2,
    });
    expect(rTodo.status).toBe(200);
    expect(execute).toHaveBeenNthCalledWith(
      2,
      'notes.todo.create',
      expect.not.objectContaining({ idempotencyKey: expect.anything() }),
      expect.objectContaining({ orgId: ORG_ID, idempotencyKey: KEY_2 }),
    );

    const rAccept = await callRpc('notes/todos/acceptSuggestions', {
      noteId: NOTE_ID,
      noteRevision: 1,
      idempotencyKey: KEY_3,
      items: [{ title: 'Follow up with client' }],
    });
    expect(rAccept.status).toBe(200);
    expect(execute).toHaveBeenNthCalledWith(
      3,
      'notes.todo.accept_suggestions',
      expect.not.objectContaining({ idempotencyKey: expect.anything() }),
      expect.objectContaining({ orgId: ORG_ID, idempotencyKey: KEY_3 }),
    );
  });

  it('keeps calls without idempotencyKey working cleanly without setting idempotencyKey option', async () => {
    const { callRpc, execute } = setupHarness();

    const rTodo = await callRpc('notes/todos/create', { title: 'Plain todo' });
    expect(rTodo.status).toBe(200);
    const [, passedInput, passedOpts] = execute.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(passedInput).not.toHaveProperty('idempotencyKey');
    expect(passedOpts).not.toHaveProperty('idempotencyKey');
  });
});
