// SPDX-License-Identifier: AGPL-3.0-only
// The read-only helper of the SePay sandbox check (#5492, tools/ops/sepay-uat-read.mjs) against the fake SePay of the adapter's tests: what each check says, that the token never reaches the output on any path,
// that an account number is cut to its last four and no transaction text or holder name is printed, that it refuses a host that is not the sandbox, and (by a source scan) that it writes no file.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SEPAY_SANDBOX_HOST } from '../../packages/bank-feed/src/index.ts';
import { FakeSepay, type FakeAccount, type FakeTransaction } from '../../packages/bank-feed/test/sepay-fake.ts';
import { assertSandboxHost, maskNumber, parseArgs, render, runChecks, scrub } from '../ops/sepay-uat-read.mjs';

type Row = Awaited<ReturnType<typeof runChecks>>[number];
const pick = (results: Row[], id: number): Row => {
  const found = results.find((r) => r.id === id);
  if (!found) throw new Error(`check ${id} missing from the results`);
  return found;
};

const TOKEN = 'sepay-sandbox-fake-token-for-tests-0123456789abcdef';
const NOW = '2026-11-20T03:00:00Z';
const ACCOUNT_ID = '5d3c8a1e-0000-4000-8000-000000000001';
const HOLDER = 'CONG TY ABC';
const NUMBER = '0011223344';
const CONTENT = 'Thanh toan don hang rieng tu';

const account = (over: Partial<FakeAccount> = {}): FakeAccount => ({ id: ACCOUNT_ID, account_holder_name: HOLDER, account_number: NUMBER, bank_short_name: 'BIDV', active: 1, ...over });

let counter = 0;
const tx = (when: string, over: Partial<FakeTransaction> = {}): FakeTransaction => {
  counter++;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    transaction_date: when,
    account_number: NUMBER,
    transfer_type: 'in',
    amount_in: '1500000',
    amount_out: '0',
    accumulated: 5_000_000,
    transaction_content: CONTENT,
    reference_number: `FT${String(counter).padStart(8, '0')}`,
    code: null,
    bank_account_id: ACCOUNT_ID,
    ...over,
  };
};

const TRANSACTIONS = [tx('2026-11-01 09:00:00'), tx('2026-11-05 10:30:00'), tx('2026-11-12 14:00:00'), tx('2026-11-18 08:15:00'), tx('2026-11-19 16:45:00')];

function setup(options: { token?: string; accounts?: FakeAccount[]; transactions?: FakeTransaction[]; limits?: boolean; checks?: number[] } = {}) {
  const clock = { now: new Date(NOW) };
  const fake = new FakeSepay(clock, [TOKEN], options.accounts ?? [account()], options.transactions ?? TRANSACTIONS);
  const run = () =>
    runChecks({
      token: options.token ?? TOKEN,
      fetchImpl: fake.fetch as unknown as typeof fetch,
      now: () => clock.now,
      // Every pause moves the clock the fake and the helper share.
      sleep: async (ms: number) => {
        clock.now = new Date(clock.now.getTime() + ms);
      },
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      ...(options.checks === undefined ? {} : { checks: options.checks }),
    });
  return { clock, fake, run };
}

describe('sepay-uat-read', () => {
  it('runs checks 0 to 3 against a sandbox that behaves, in plain words, and judges what it can', async () => {
    const { run } = setup();
    const results = await run();
    expect(results.map((r: Row) => r.id)).toEqual([0, 1, 2, 3]);
    expect(pick(results, 0)).toMatchObject({ held: true });
    expect(pick(results, 0).words).toContain('the token was accepted');
    expect(pick(results, 0).words).toContain('1 active bank account listed (****3344)');
    expect(pick(results, 0).words).toContain('a wrong token is refused as 401');
    // The references are facts for a person to compare with the bank's file: the helper does not judge them.
    expect(pick(results, 1)).toMatchObject({ held: null });
    expect(pick(results, 1).words).toContain('5 lines over the 31 days read');
    expect(pick(results, 2)).toMatchObject({ held: true });
    expect(pick(results, 2).words).toContain('the same 1 id on two reads');
    expect(pick(results, 3)).toMatchObject({ held: true });
    expect(pick(results, 3).words).toContain('5 lines over the first windows, oldest first: yes, no duplicate lines');
  });

  it('says a refused token plainly and stops reading', async () => {
    const { run } = setup({ token: 'not-the-sandbox-token-at-all-0123456789' });
    const results = await run();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: 0, held: false });
    expect(results[0]?.words).toContain('SePay refused the token (HTTP 401)');
  });

  it('shows a reference that looks like SePay\'s own id, which a person must weigh', async () => {
    const { run } = setup({ transactions: [tx('2026-11-18 08:00:00', { reference_number: '' }), tx('2026-11-19 08:00:00')] });
    const results = await run();
    expect(pick(results, 1).words).toContain('2 lines over the 31 days read, 1 of them with a reference that looks like SePay\'s own id');
  });

  it('says it skipped checks 1 to 3 when the token reaches no active account', async () => {
    const { run } = setup({ accounts: [] });
    const results = await run();
    expect(results.map((r: Row) => r.id)).toEqual([0, 1, 2, 3]);
    expect(results[1]?.words).toContain('skipped: the token reaches no active bank account');
    expect(results[1]?.held).toBeNull();
  });

  it('reports a failed account list on every check asked for, none vanishing', async () => {
    // Check 0 is not asked for, so the wrong token only shows when the shared account read fails.
    const { run } = setup({ token: 'not-the-sandbox-token-at-all-0123456789', checks: [1, 2, 3] });
    const results = await run();
    expect(results.map((r: Row) => r.id)).toEqual([1, 2, 3]);
    for (const r of results) {
      expect(r).toMatchObject({ held: false });
      expect(r.words).toContain('the account list failed: credentials');
    }
  });

  it('adds check 5 only on request: a burst from two adapters meets the 429 and the pause recovers', async () => {
    const plain = await setup().run();
    expect(plain.some((r: Row) => r.id === 5)).toBe(false);
    const { run } = setup({ limits: true, checks: [] });
    const results = await run();
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe(5);
    expect(results[0]?.words).toContain('10 calls from two adapters at once');
    expect(results[0]?.words).toMatch(/answers? 429, Retry-After sent/);
    expect(results[0]?.words).toContain('a call after a 2 second pause succeeded');
  });

  it('prints neither the token, a full account number, a holder name nor any transaction text, on any path', async () => {
    const outputs: string[] = [];
    for (const options of [{}, { limits: true }, { token: 'not-the-sandbox-token-at-all-0123456789' }, { accounts: [] as FakeAccount[] }, { accounts: [account({ active: 0 })] }]) {
      const { run } = setup(options);
      const results = await run();
      outputs.push(render(results, { token: (options as { token?: string }).token ?? TOKEN, now: () => new Date(NOW) }));
    }
    const all = outputs.join('\n');
    for (const secret of [TOKEN, 'not-the-sandbox-token-at-all-0123456789', NUMBER, HOLDER, CONTENT]) expect(all, secret).not.toContain(secret);
    expect(all).not.toMatch(/\d{8,}/);
    // What it does print: the last four digits and the evidence table of the runbook.
    expect(all).toContain('****3344');
    expect(all).toContain('| Check | Date | What was seen (no secrets)');
    expect(all).toContain('| 0 Connection, wrong token | 2026-11-20 |');
  });

  it('scrubs a token wherever it appears and cuts every long run of digits to its last four', () => {
    expect(scrub(`Bearer ${TOKEN} failed for ${NUMBER} and 123456789012`, TOKEN)).toBe('Bearer [token] failed for ****3344 and ****9012');
    expect(scrub('no secret here, 4 digits 1234 stay', TOKEN)).toBe('no secret here, 4 digits 1234 stay');
    expect(maskNumber('1234567890')).toBe('****7890');
    expect(maskNumber('12')).toBe('****');
    expect(maskNumber(undefined)).toBe('****');
  });

  it('refuses any host that is not the SePay sandbox', () => {
    expect(() => assertSandboxHost('userapi.sepay.vn')).toThrow(/sandbox/);
    expect(() => assertSandboxHost('example.test')).toThrow(/sandbox/);
    expect(() => assertSandboxHost(undefined)).not.toThrow();
    expect(() => assertSandboxHost(SEPAY_SANDBOX_HOST)).not.toThrow();
  });

  it('reads its options: checks 0 to 3 by default, a list, and --limits for check 5', () => {
    expect(parseArgs([])).toEqual({ checks: [0, 1, 2, 3], limits: false });
    expect(parseArgs(['--checks', '0,2', '--limits'])).toEqual({ checks: [0, 2], limits: true });
    expect(() => parseArgs(['--checks', '4'])).toThrow(/check 5 is --limits/);
    expect(() => parseArgs(['--checks', ''])).toThrow(/check 5 is --limits/);
    expect(() => parseArgs(['--checks', '0,,1'])).toThrow(/check 5 is --limits/);
    expect(() => parseArgs(['--checks'])).toThrow(/check 5 is --limits/);
    expect(() => parseArgs(['--token', 'abc'])).toThrow(/unknown option/);
  });

  it('keeps to its promises in the source: the token only from the environment, no file written, no SePay path or production host of its own', () => {
    const source = readFileSync(new URL('../ops/sepay-uat-read.mjs', import.meta.url), 'utf8');
    expect(source).toContain('process.env[TOKEN_VARIABLE]');
    // Code only: the comments above the imports may name what the tool avoids.
    const code = source
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    expect(code).not.toMatch(/from 'node:fs|from "node:fs|require\(/);
    expect(code).not.toMatch(/writeFile|appendFile|createWriteStream|mkdir/);
    expect(code).not.toContain('/v2/');
    expect(code).not.toContain('userapi.sepay.vn');
    expect(code).not.toMatch(/argv\[[^\]]*token/i);
  });
});
