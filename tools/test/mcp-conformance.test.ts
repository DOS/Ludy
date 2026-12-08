// SPDX-License-Identifier: AGPL-3.0-only
// The MCP conformance tool (issue #4592): it passes a server that follows the rules and names the check that fails when one rule is broken. The
// broken servers are tools/mcp-conformance/fake-server.mjs with one flaw each; the wake-up receivers are the tool's sample receiver with one fault.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { hintProblems, isProposalShaped, parseMcpBody, runConformance } from '../mcp-conformance/checks.mjs';
import { main, parseOptions } from '../mcp-conformance/cli.mjs';
import { FAKE_OWNER_TOKEN, startFakeServer } from '../mcp-conformance/fake-server.mjs';
import { sampleOf } from '../mcp-conformance/sample-args.mjs';
import { VECTORS, createReceiver } from '../mcp-conformance/wake.mjs';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function fake(flaws: string[] = []) {
  const server = await startFakeServer({ flaws });
  closers.push(server.close);
  return server;
}
const failed = (results: { name: string; status: string }[]) => results.filter((r) => r.status === 'fail').map((r) => r.name);
const statusOf = (results: { name: string; status: string }[], name: string) => results.find((r) => r.name === name)?.status;

describe('mcp conformance against a server that follows the rules', () => {
  it('passes every check, the pairing code path and the member-bound grant included', async () => {
    const server = await fake();
    const results = await runConformance({ url: server.url, signUp: true });
    expect(failed(results)).toEqual([]);
    expect(results.filter((r) => r.status === 'skip').map((r) => r.name)).toEqual([]);
    expect(statusOf(results, 'pairing.code')).toBe('pass');
    expect(results.find((r) => r.name === 'pairing.code')?.message).toContain('disconnect it');
    for (const name of ['member.switch-off-refuses', 'member.consent', 'member.tools', 'member.write-refused', 'member.grants-own', 'member.revoke-ends', 'member.switch-off-ends']) expect(statusOf(results, name), name).toBe('pass');
    for (const name of ['metadata.protected-resource', 'metadata.authorization-server', 'mcp.challenge', 'oauth.pkce-required', 'oauth.resource-indicator', 'oauth.flow', 'tools.hints-present', 'tools.hints-match-tier', 'proposals.no-execution', 'wake.vectors', 'wake.stale-timestamp-refused', 'wake.repeated-event-id']) {
      expect(statusOf(results, name), name).toBe('pass');
    }
  });

  it('skips the member checks, and says why, when the account is given and not made (a real org is never changed)', async () => {
    const server = await fake();
    const results = await runConformance({ url: server.url, token: FAKE_OWNER_TOKEN });
    expect(failed(results)).toEqual([]);
    expect(statusOf(results, 'member.switch-off-refuses')).toBe('skip');
    expect(results.find((r) => r.name === 'member.switch-off-refuses')?.message).toContain('--sign-up');
    expect(statusOf(results, 'member.consent')).toBe('skip');
  });

  it('skips the consent flow and what needs its token, and says why, when no account is given', async () => {
    const server = await fake();
    const results = await runConformance({ url: server.url });
    expect(failed(results)).toEqual([]);
    expect(statusOf(results, 'oauth.pkce-required')).toBe('pass');
    expect(statusOf(results, 'oauth.flow')).toBe('skip');
    expect(results.find((r) => r.name === 'oauth.flow')?.message).toContain('--sign-up');
    expect(statusOf(results, 'tools.hints-match-tier')).toBe('skip');
  });
});

describe('mcp conformance names the check a broken server fails', () => {
  const cases: [string, string[], string[]][] = [
    ['protected resource metadata missing', ['no-resource-metadata'], ['metadata.protected-resource']],
    ['protected resource metadata names another resource', ['wrong-resource'], ['metadata.protected-resource']],
    ['the 401 does not point at the resource metadata', ['no-challenge-pointer'], ['mcp.challenge']],
    ['PKCE is not required', ['no-pkce'], ['oauth.pkce-required']],
    ['any resource is accepted', ['any-resource'], ['oauth.resource-indicator']],
    ['the access token is for another audience', ['wrong-audience'], ['oauth.flow']],
    ['the redirect has no iss although the metadata advertises it (RFC 9207)', ['missing-iss'], ['oauth.flow']],
    ['a tool has no hints', ['readonly-missing'], ['tools.hints-present']],
    ['a read tool is also destructive', ['read-destructive'], ['tools.hints-present']],
    ['a proposal tool says it is read only', ['proposal-readonly'], ['tools.hints-match-tier']],
    ['the protected resource names an authorization server on another origin', ['foreign-issuer'], ['metadata.authorization-server']],
    ['an endpoint of the authorization server is on another origin', ['foreign-endpoint'], ['metadata.authorization-server']],
    ['an R2 tool executes instead of proposing', ['proposal-executes'], ['proposals.no-execution']],
    ['a pairing code can be traded twice', ['pairing-reusable'], ['pairing.code']],
    ['a used code is answered differently from an unknown one', ['pairing-tells-apart'], ['pairing.code']],
    ['the pairing token is accepted on /api', ['pairing-token-on-api'], ['pairing.code']],
    ['the pairing token carries a write scope', ['pairing-write-scope'], ['pairing.code']],
    ['the pairing route answers a token without the lpt_ prefix', ['pairing-no-token'], ['pairing.code']],
  ];
  for (const [what, flaws, expected] of cases) {
    it(`${what}: fails ${expected.join(', ')} and nothing else it does not depend on`, async () => {
      const server = await fake(flaws);
      const results = await runConformance({ url: server.url, token: FAKE_OWNER_TOKEN });
      expect(failed(results)).toEqual(expected);
      const bad = results.find((r) => r.status === 'fail');
      expect(bad?.message.length).toBeGreaterThan(20);
    });
  }

  it('stays on the origin it was given: a foreign issuer is never fetched, a foreign redirect is never followed', async () => {
    const issuer = await fake(['foreign-issuer']);
    const results = await runConformance({ url: issuer.url, token: FAKE_OWNER_TOKEN });
    expect(results.find((r) => r.name === 'metadata.authorization-server')?.message).toContain('nothing is fetched from another address');
    const redirected = await fake(['foreign-redirect']);
    const second = await runConformance({ url: redirected.url, token: FAKE_OWNER_TOKEN });
    expect(failed(second)).toEqual(['oauth.flow']);
    expect(second.find((r) => r.name === 'oauth.flow')?.message).toContain('another origin');
  });

  it('the executing R2 tool never gets its effect hidden: the message says what it answered', async () => {
    const server = await fake(['proposal-executes']);
    const results = await runConformance({ url: server.url, token: FAKE_OWNER_TOKEN, only: 'proposals.' });
    // Without the earlier checks the proposal check has nothing to read: it is skipped, not passed.
    expect(statusOf(results, 'proposals.no-execution')).toBe('skip');
    const all = await runConformance({ url: server.url, token: FAKE_OWNER_TOKEN });
    expect(all.find((r) => r.name === 'proposals.no-execution')?.message).toMatch(/instead of \{ proposalId, status: "pending" \}/);
    expect(server.executed.length).toBeGreaterThan(0);
  });

  it('skips the proposal check with the scope named when no proposal tool is listed', async () => {
    const server = await fake(['no-proposal-tool']);
    const results = await runConformance({ url: server.url, token: FAKE_OWNER_TOKEN });
    expect(failed(results)).toEqual([]);
    expect(results.find((r) => r.name === 'proposals.no-execution')?.message).toContain('ludy.engage.write');
  });
});

describe('the member-bound grant checks name the rule a broken server breaks', () => {
  const cases: [string, string, string][] = [
    ['the consent page offers the org to a member while the switch is off', 'member-offered-when-off', 'member.switch-off-refuses'],
    ['a member-bound grant is given a write scope', 'member-write-allowed', 'member.write-refused'],
    ['a member-bound grant is offered write tools', 'member-gets-writes', 'member.tools'],
    ['a member sees every connection of the org', 'grant-list-sees-all', 'member.grants-own'],
    ['a revoked member grant keeps working', 'revoke-keeps-working', 'member.revoke-ends'],
    ['the refusal after a revoke names its reason', 'refusal-names-reason', 'member.revoke-ends'],
    ['a member grant keeps working after the switch is turned off', 'switch-off-keeps-working', 'member.switch-off-ends'],
  ];
  for (const [what, flaw, expected] of cases) {
    it(`${what}: fails ${expected} and nothing else`, async () => {
      const server = await fake([flaw]);
      const results = await runConformance({ url: server.url, signUp: true });
      expect(failed(results)).toEqual([expected]);
    });
  }

  it('makes its own owner, org and second factor, even when an owner\'s token is given: that token is never the one that switches an org', async () => {
    const server = await fake();
    // FAKE_OWNER_TOKEN has no second factor, so inviting with it would be refused: the member checks pass only with the throwaway owner they make themselves.
    const results = await runConformance({ url: server.url, signUp: true, token: FAKE_OWNER_TOKEN });
    expect(failed(results)).toEqual([]);
    expect(statusOf(results, 'member.consent')).toBe('pass');
    expect(statusOf(results, 'member.switch-off-ends')).toBe('pass');
  });

  it('needs the metadata checks, so --only member. alone is skipped with that reason', async () => {
    const server = await fake();
    const alone = await runConformance({ url: server.url, signUp: true, only: 'member.' });
    expect(statusOf(alone, 'member.switch-off-refuses')).toBe('skip');
    expect(alone[0]?.message).toContain('metadata.authorization-server');
  });
});

describe('the pairing code check', () => {
  it('skips with the reason when no account can make a code, and uses a code it is given', async () => {
    const server = await fake();
    const none = await runConformance({ url: server.url, only: 'pairing.' });
    expect(statusOf(none, 'pairing.code')).toBe('skip');
    expect(none[0]?.message).toContain('--sign-up');
    // A code made by a person in Settings (here: made through the fake's own route) is traded as given.
    const made = await fetch(`${server.url}/api/rpc/mcp/pairing/issue`, { method: 'POST', headers: { authorization: `Bearer ${FAKE_OWNER_TOKEN}`, 'x-ludy-org': 'fake-org', 'content-type': 'application/json' }, body: '{"json":{"label":"x"}}' });
    const code = ((await made.json()) as { json: { code: string } }).json.code;
    const given = await runConformance({ url: server.url, pairingCode: code, only: 'pairing.' });
    expect(statusOf(given, 'pairing.code')).toBe('pass');
    expect(given[0]?.message).toContain('the code you gave');
  });

  it('skips, never fails, when the account cannot make a code (a second factor is needed)', async () => {
    const server = await fake();
    const results = await runConformance({ url: server.url, token: 'not-the-owner', org: 'fake-org', only: 'pairing.' });
    expect(statusOf(results, 'pairing.code')).toBe('skip');
    expect(results[0]?.message).toContain('MCP_CONFORMANCE_PAIRING_CODE');
  });

  it('reads the code from the environment', () => {
    expect(parseOptions(['--url', 'http://127.0.0.1:1'], { MCP_CONFORMANCE_PAIRING_CODE: 'ABCD-EFGH-JKMN' }).pairingCode).toBe('ABCD-EFGH-JKMN');
  });
});

describe('the wake-up webhook samples', () => {
  const run = async (flaws: string[]) => {
    const secret = 'whsec_conformance_test_secret';
    const receiver = createReceiver(secret, { flaws });
    const wakeUrl = await receiver.listen();
    closers.push(receiver.close);
    return runConformance({ url: 'http://127.0.0.1:1', wakeUrl, wakeSecret: secret, only: 'wake.' });
  };

  it('a receiver that follows the runbook passes every sample', async () => {
    const results = await run([]);
    expect(failed(results)).toEqual([]);
    expect(results.filter((r) => r.status === 'pass').map((r) => r.name)).toEqual(['wake.vectors', 'wake.valid-accepted', 'wake.window-accepted', 'wake.bad-signature-refused', 'wake.stale-timestamp-refused', 'wake.rotation-accepted', 'wake.repeated-event-id']);
  });

  it('a receiver that accepts a stale timestamp fails wake.stale-timestamp-refused', async () => {
    expect(failed(await run(['accept-stale']))).toEqual(['wake.stale-timestamp-refused']);
  });

  it('a receiver that does not check the signature fails wake.bad-signature-refused (and the stale rule it also skips)', async () => {
    expect(failed(await run(['accept-forged']))).toEqual(['wake.bad-signature-refused', 'wake.stale-timestamp-refused']);
  });

  it('the sample receiver handles a repeated event id once, and a fault of its own shows as wake.repeated-event-id', async () => {
    const good = await runConformance({ url: 'http://127.0.0.1:1', only: 'wake.repeated' });
    expect(statusOf(good, 'wake.repeated-event-id')).toBe('pass');
    // Over HTTP alone a repeat answered 2xx cannot be told from a handled one: the tool counts only on its own receiver.
    const bad = await runConformance({ url: 'http://127.0.0.1:1', only: 'wake.repeated', receiverFlaws: ['process-repeats'] });
    expect(failed(bad)).toEqual(['wake.repeated-event-id']);
    expect(bad[0]?.message).toContain('2 times');
  });

  it('skips with the reason when your own receiver is named without its secret', async () => {
    const results = await runConformance({ url: 'http://127.0.0.1:1', wakeUrl: 'http://127.0.0.1:1/wake', only: 'wake.valid' });
    expect(statusOf(results, 'wake.valid-accepted')).toBe('skip');
    expect(results[0]?.message).toContain('MCP_CONFORMANCE_WAKE_SECRET');
  });

  it('its test vectors are the runbook\'s', () => {
    const runbook = readFileSync(new URL('../../docs/runbooks/mcp-wake-webhook.md', import.meta.url), 'utf8');
    for (const text of [VECTORS.signer, VECTORS.previous, VECTORS.ping.body, VECTORS.ping.signature, VECTORS.schedule.body, VECTORS.schedule.signature, VECTORS.rotation]) {
      expect(runbook).toContain(text);
    }
  });
});

describe('the hint rules and the helpers', () => {
  const proposal = { type: 'object', properties: { proposalId: { type: 'string' }, status: { enum: ['pending'] } }, required: ['proposalId', 'status'] };

  it('reads a proposal tool by its answer, and asks it to be neither read only nor destructive', () => {
    expect(isProposalShaped(proposal)).toBe(true);
    expect(isProposalShaped({ type: 'object', properties: { id: { type: 'string' } } })).toBe(false);
    const ok = { name: 'a', outputSchema: proposal, annotations: { readOnlyHint: false, destructiveHint: false } };
    expect(hintProblems([ok])).toEqual({ present: [], tier: [] });
    expect(hintProblems([{ ...ok, annotations: { readOnlyHint: false, destructiveHint: true } }]).tier).toHaveLength(1);
    expect(hintProblems([{ ...ok, annotations: { readOnlyHint: true, destructiveHint: false } }]).tier).toHaveLength(1);
  });

  it('asks for both hints as booleans, and refuses a tool that is read only and destructive', () => {
    expect(hintProblems([{ name: 'a' }]).present).toEqual(['a: no annotations']);
    expect(hintProblems([{ name: 'a', annotations: { readOnlyHint: true } }]).present).toEqual(['a: destructiveHint is missing']);
    expect(hintProblems([{ name: 'a', annotations: { readOnlyHint: 'yes', destructiveHint: false } }]).present).toEqual(['a: readOnlyHint is missing']);
    expect(hintProblems([{ name: 'a', annotations: { readOnlyHint: true, destructiveHint: true } }]).present).toHaveLength(1);
    expect(hintProblems([{ name: 'a', annotations: { readOnlyHint: true, destructiveHint: false } }])).toEqual({ present: [], tier: [] });
  });

  it('makes sample arguments that pass the schema a tool advertises', () => {
    const args = sampleOf({ type: 'object', properties: { conversationId: { type: 'string', format: 'uuid' }, body: { type: 'string', minLength: 3 }, n: { type: 'integer', minimum: 2 }, mode: { enum: ['a', 'b'] }, note: { type: ['string', 'null'] } }, required: ['conversationId', 'body', 'n', 'mode'] }) as Record<string, unknown>;
    expect(args['conversationId']).toMatch(/^[0-9a-f-]{36}$/);
    expect(String(args['body']).length).toBeGreaterThanOrEqual(3);
    expect(args['n']).toBe(2);
    expect(args['mode']).toBe('a');
    expect('note' in args).toBe(false);
  });
});

describe('the command line', () => {
  it('needs --url', () => {
    expect(() => parseOptions([], {})).toThrow('--url');
    expect(() => parseOptions(['--url', 'nope'], {})).toThrow('--url');
    expect(() => parseOptions(['--url', 'http://localhost:8080', '--proposal-args', '[1]'], {})).toThrow('JSON object');
    expect(() => parseOptions(['--url', 'http://localhost:8080', '--proposal-args', '{}'], {})).toThrow('--proposal-tool');
  });

  it('reads the token and the receiver secret from the environment, never from an argument', () => {
    const options = parseOptions(['--url', 'http://localhost:8080', '--sign-up'], { MCP_CONFORMANCE_TOKEN: 't', MCP_CONFORMANCE_WAKE_SECRET: 's' });
    expect(options).toMatchObject({ url: 'http://localhost:8080', signUp: true, token: 't', wakeSecret: 's' });
    expect(() => parseOptions(['--url', 'http://localhost:8080', '--token', 'x'], {})).toThrow();
  });

  it('exits 2 for a usage error, 1 when a check fails and 0 when none does', async () => {
    const quiet = async (argv: string[]) => {
      const log = console.log;
      const error = console.error;
      console.log = () => undefined;
      console.error = () => undefined;
      try {
        return await main(argv, { MCP_CONFORMANCE_TOKEN: FAKE_OWNER_TOKEN });
      } finally {
        console.log = log;
        console.error = error;
      }
    };
    expect(await quiet([])).toBe(2);
    const good = await fake();
    expect(await quiet(['--url', good.url])).toBe(0);
    const bad = await fake(['no-pkce']);
    expect(await quiet(['--url', bad.url, '--json'])).toBe(1);
  });

  it('--strict fails a run that did not show a rule (no proposal tool listed, no account for the consent page); without it the run says incomplete', async () => {
    const lines: string[] = [];
    const run = async (argv: string[], env: Record<string, string>) => {
      const log = console.log;
      console.log = (line: string) => void lines.push(String(line));
      try {
        return await main(argv, env);
      } finally {
        console.log = log;
      }
    };
    const noProposals = await fake(['no-proposal-tool']);
    const env = { MCP_CONFORMANCE_TOKEN: FAKE_OWNER_TOKEN };
    expect(await run(['--url', noProposals.url], env)).toBe(0);
    expect(lines.join('\n')).toContain('incomplete: proposals.no-execution');
    expect(await run(['--url', noProposals.url, '--strict'], env)).toBe(1);
    const noAccount = await fake();
    lines.length = 0;
    expect(await run(['--url', noAccount.url], {})).toBe(0);
    expect(lines.join('\n')).toContain('incomplete: oauth.flow');
    expect(await run(['--url', noAccount.url, '--strict'], {})).toBe(1);
    const complete = await fake();
    // The member checks make their own accounts, so a run that was given an account and not --sign-up did not show them: strict fails it, and a run that may sign up shows every rule.
    expect(await run(['--url', complete.url, '--strict'], env)).toBe(1);
    expect(await run(['--url', complete.url, '--strict', '--sign-up'], env)).toBe(0);
  });
});

describe('mcp conformance review fixes', () => {
  it('an --org the account may not connect fails oauth.flow instead of connecting another org', async () => {
    const server = await fake([]);
    const results = await runConformance({ url: server.url, token: FAKE_OWNER_TOKEN, org: 'not-mine' });
    expect(failed(results)).toEqual(['oauth.flow']);
    expect(results.find((r) => r.name === 'oauth.flow')?.message).toContain('--org not-mine');
  });

  it('reads an event stream answer whose JSON spans several data lines, after a notification event', () => {
    const text = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\n\nevent: message\ndata: {"jsonrpc":"2.0",\ndata: "id":1,"result":{"ok":true}}\n\n';
    expect(parseMcpBody(text, 'text/event-stream')).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  });
});
