#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// The read-only helper of the SePay sandbox check (#5492, docs/runbooks/sepay-uat-check.md): it runs checks 0, 1 (the reference facts), 2, 3 and 5 against the SePay SANDBOX through the
// bank feed adapter that already exists (sepayBankFeed: the bank accounts a token reaches and the transactions of one account, nothing else), and prints each check in plain words and one
// evidence block to paste on #5492.
//
//   SEPAY_UAT_TOKEN=<the sandbox API token> node tools/ops/sepay-uat-read.mjs [--checks 0,1,2,3] [--limits]
//
// What it never does, and a test keeps it so:
// - It takes the token from the environment variable only (never an argument, so it is not in a process list or a shell history) and never prints it, not even in part; every line of output is
//   scrubbed of it, and a long run of digits (an account number, a reference) is cut down to its last four.
// - It writes no file and imports no file system module.
// - It calls the SePay sandbox host only, through allowlistedFetch: `SEPAY_UAT_HOST`, when set, must be that host or the run is refused. The production host is not on the allowlist it builds.
// - It prints counts, dates and words: no transaction text, no holder name, no amount, no full account number (the last 4 digits at most).
// Check 4 (reading SePay's pages), check 6 (the webhook) and check 7 (a statement over the feed) are not run here, and neither are the manual parts of 0 to 2 (a token with no active account, a rotated token,
// the bank's own statement file for check 1): the runbook says so. `--limits` adds check 5, which sends a short burst of the account-list read from two adapters at once; it is off unless asked for.
import { pathToFileURL } from 'node:url';
import { SEPAY_SANDBOX_HOST, SepayError, allowlistedFetch, sepayBankFeed } from '../../packages/bank-feed/src/index.ts';

/**
 * One check's outcome: `held` null means "to be judged by a person".
 * @typedef {{ id: number, title: string, held: boolean | null, words: string }} CheckResult
 */

export const TOKEN_VARIABLE = 'SEPAY_UAT_TOKEN';
// A made-up token for the "a wrong token is refused" probe: it is not anyone's secret.
const WRONG_TOKEN = 'uat-probe-not-a-real-token-0000000000';
const MAX_ACCOUNTS_READ = 3;
const CHECKS_ON_ACCOUNTS = [[1, 'Reference facts'], [2, 'Account ids'], [3, 'Shape, paging, order']];
const MAX_PULLS = 20;
const LIMIT_CALLS_PER_ADAPTER = 5;
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The sandbox only: the host the run would talk to, or a refusal.
export function assertSandboxHost(host) {
  if (host !== undefined && host !== SEPAY_SANDBOX_HOST) throw new Error(`refused: this tool talks to the SePay sandbox (${SEPAY_SANDBOX_HOST}) only`);
}

// All but the last four digits hidden.
export const maskNumber = (digits) => (typeof digits === 'string' && digits.length >= 4 ? `****${digits.slice(-4)}` : '****');

// Output made safe to print: the token is replaced (the run trims it first), then any run of 8 or more digits keeps its last four.
export function scrub(text, token) {
  let out = String(text);
  if (token) out = out.split(token).join('[token]');
  return out.replace(/\d{8,}/g, (run) => `****${run.slice(-4)}`);
}

const credential = (apiToken) => JSON.stringify({ apiToken });
const kindOf = (error) => (error instanceof SepayError ? error.kind : 'unknown');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function recordingFetch(inner, seen) {
  return async (input, init) => {
    const response = await inner(input, init);
    const asked = Number(response.headers.get('retry-after'));
    seen.push({ status: response.status, retryAfter: response.headers.has('retry-after'), retryAfterSeconds: Number.isFinite(asked) ? asked : 0 });
    return response;
  };
}

// The checks, in order. Each returns a CheckResult: held null is "to be judged by a person" (the tool saw facts, it cannot compare them).
/** @returns {Promise<CheckResult[]>} */
export async function runChecks({ token, fetchImpl = fetch, now = () => new Date(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), checks = [0, 1, 2, 3], limits = false }) {
  const seen = [];
  const base = recordingFetch(fetchImpl, seen);
  const adapter = (spacingMs) => sepayBankFeed({ fetch: allowlistedFetch([SEPAY_SANDBOX_HOST], base), host: SEPAY_SANDBOX_HOST, now, sleep, ...(spacingMs === undefined ? {} : { spacingMs }) });
  // One adapter for every ordinary call, so the pause between calls (the 3 requests a second of one address) holds across checks; only the burst of check 5 uses others.
  const shared = adapter();
  const secret = credential(token);
  const pulled = new Map();
  const pullOf = async (accountId) => {
    if (!pulled.has(accountId)) pulled.set(accountId, await pullAll(shared, secret, accountId));
    return pulled.get(accountId);
  };
  /** @type {CheckResult[]} */
  const results = [];
  const want = (id) => checks.includes(id);
  let accounts = null;
  const readAccounts = async () => {
    accounts = accounts ?? (await shared.accounts(secret));
    return accounts;
  };

  if (want(0)) {
    const lines = [];
    let held = true;
    let refused = false;
    try {
      await shared.check(secret);
      lines.push('the token was accepted');
    } catch (error) {
      held = false;
      refused = true;
      lines.push(kindOf(error) === 'credentials' ? 'SePay refused the token (HTTP 401)' : `the connection test failed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    if (held) {
      try {
        const list = await readAccounts();
        lines.push(`${plural(list.length, 'active bank account')} listed${list.length > 0 ? ` (${list.map((a) => maskNumber(a.accountNumber)).join(', ')})` : ''}`);
        if (list.length === 0) held = false;
      } catch (error) {
        held = false;
        lines.push(`the account list failed: ${kindOf(error)}`);
      }
    }
    try {
      await shared.check(credential(WRONG_TOKEN));
      lines.push('a wrong token was NOT refused');
      held = false;
    } catch (error) {
      const probeRefused = kindOf(error) === 'credentials';
      lines.push(probeRefused ? 'a wrong token is refused as 401' : `a wrong token was answered another way (${kindOf(error)}), not as 401`);
      if (!probeRefused) held = false;
    }
    lines.push('by hand: a token with no active account');
    results.push({ id: 0, title: 'Connection, wrong token', held, words: lines.join('; ') });
    // A token that does not work (check 0 itself failed) reads nothing more. A wrong-token probe answered in another way is only a fact about SePay: it is recorded above and the reads go on.
    if (refused) return results;
  }

  if (want(1) || want(2) || want(3)) {
    let list = [];
    let listFailed = false;
    try {
      list = await readAccounts();
    } catch (error) {
      listFailed = true;
      // The one shared read failed, so every check asked for reports it (none may vanish from the output).
      for (const [id, title] of CHECKS_ON_ACCOUNTS) if (want(id)) results.push({ id, title, held: false, words: `the account list failed: ${kindOf(error)}` });
    }
    // With no active account there is nothing to read: say so for each check asked, instead of printing nothing.
    if (!listFailed && list.length === 0) {
      for (const [id, title] of CHECKS_ON_ACCOUNTS) {
        if (want(id)) results.push({ id, title, held: null, words: 'skipped: the token reaches no active bank account, so there is nothing to read' });
      }
    }

    if (want(1) && list.length > 0) {
      const parts = [];
      for (const account of list.slice(0, MAX_ACCOUNTS_READ)) {
        try {
          const { lines } = await pullOf(account.externalAccountId);
          const refs = lines.map((l) => l.reference);
          const idLike = refs.filter((r) => UUID_LIKE.test(r)).length;
          const lengths = refs.map((r) => r.length);
          const shortest = lengths.reduce((a, b) => Math.min(a, b), Infinity);
          const longest = lengths.reduce((a, b) => Math.max(a, b), 0);
          parts.push(
            `${maskNumber(account.accountNumber)}: ${plural(lines.length, 'line')} over the 31 days read, ${idLike} of them with a reference that looks like SePay's own id (reference_number empty)` +
              (lengths.length > 0 ? `, reference length ${shortest} to ${longest}` : ''),
          );
        } catch (error) {
          parts.push(`${maskNumber(account.accountNumber)}: reading failed (${kindOf(error)})`);
        }
      }
      results.push({ id: 1, title: 'Reference facts', held: null, words: `${parts.join('; ')}; by hand: compare with the bank's statement file (the accountant), never the references themselves` });
    }

    if (want(2) && list.length > 0) {
      try {
        const again = await shared.accounts(secret);
        const first = new Set(list.map((a) => a.externalAccountId));
        const second = new Set(again.map((a) => a.externalAccountId));
        const same = first.size === second.size && [...first].every((id) => second.has(id));
        const wellFormed = [...first].every((id) => typeof id === 'string' && id.length >= 1);
        results.push({
          id: 2,
          title: 'Account ids',
          held: same && wellFormed,
          words: `${same ? `the same ${plural(first.size, 'id')} on two reads` : `the ids differ between two reads (${first.size} then ${second.size})`}; by hand: a rotated token, an account switched off and on`,
        });
      } catch (error) {
        results.push({ id: 2, title: 'Account ids', held: false, words: `the second read failed: ${kindOf(error)}` });
      }
    }

    if (want(3) && list.length > 0) {
      const account = list[0];
      try {
        const { lines: all, lastLines, cursor } = await pullOf(account.externalAccountId);
        const dates = all.map((l) => l.date);
        const ascending = dates.every((d, i) => i === 0 || dates[i - 1] <= d);
        const refs = all.map((l) => l.reference);
        const duplicates = refs.length - new Set(refs).size;
        const later = await shared.pull(secret, account.externalAccountId, cursor);
        const laterRefs = new Set(later.transactions.map((l) => l.reference));
        const reread = lastLines.filter((l) => laterRefs.has(l.reference)).length;
        results.push({
          id: 3,
          title: 'Shape, paging, order',
          held: ascending && duplicates === 0,
          words:
            `${maskNumber(account.accountNumber)}: ${plural(all.length, 'line')} over the first windows, oldest first: ${ascending ? 'yes' : 'NO'}, ${duplicates === 0 ? 'no duplicate lines' : `${plural(duplicates, 'line')} appear twice`}; ` +
            `the next pull from the saved cursor re-read ${plural(reread, 'line')} of the last window (the last two days are read again on purpose); by hand: whether the transaction at a window's last second is stored once`,
        });
      } catch (error) {
        results.push({ id: 3, title: 'Shape, paging, order', held: false, words: `reading failed: ${kindOf(error)}` });
      }
    }
  }

  if (limits) {
    const burst = [];
    // Let the one-second window of the calls above end first, so the burst measures the limit and not the checks before it.
    if (checks.length > 0) await sleep(1100);
    const mark = seen.length;
    const one = async () => {
      const bare = adapter(0);
      for (let i = 0; i < LIMIT_CALLS_PER_ADAPTER; i++) {
        try {
          await bare.accounts(secret);
          burst.push('ok');
        } catch (error) {
          burst.push(kindOf(error));
        }
      }
    };
    await Promise.all([one(), one()]);
    const during = seen.slice(mark);
    const limited = during.filter((s) => s.status === 429);
    // At least 2 seconds, longer when SePay asked for longer (at most 30).
    const pause = Math.min(30_000, Math.max(2000, ...limited.map((s) => s.retryAfterSeconds * 1000)));
    await sleep(pause);
    let recovered = true;
    try {
      await shared.check(secret);
    } catch {
      recovered = false;
    }
    results.push({
      id: 5,
      title: 'Limits and 429',
      held: !recovered ? false : limited.length === 0 ? null : limited.every((s) => s.retryAfter) ? true : null,
      words:
        `${plural(burst.length, 'call')} from two adapters at once: ${limited.length === 0 ? 'no 429 answered (the limit was not reached)' : `${plural(limited.length, 'answer')} 429, Retry-After ${limited.every((s) => s.retryAfter) ? 'sent' : 'not always sent'}`}; ` +
        `a call after a ${pause / 1000} second pause ${recovered ? 'succeeded' : 'failed'}`,
    });
  }

  results.sort((a, b) => a.id - b.id);
  return results;
}

// Every pull of an account until `more` is false, as the worker does it (at most MAX_PULLS): all the lines, the lines of the last window, and the cursor to pull from next.
async function pullAll(adapter, secret, accountId) {
  const lines = [];
  let lastLines = [];
  let cursor = null;
  for (let i = 0; i < MAX_PULLS; i++) {
    const pulled = await adapter.pull(secret, accountId, cursor);
    lines.push(...pulled.transactions);
    lastLines = pulled.transactions;
    cursor = pulled.cursor;
    if (!pulled.more) break;
  }
  return { lines, lastLines, cursor };
}

// The words of each check and the block to paste on #5492 (the table of the runbook), scrubbed.
/**
 * @param {CheckResult[]} results
 * @param {{ token?: string, now?: () => Date }} [options]
 */
export function render(results, { token, now = () => new Date() } = {}) {
  const date = now().toISOString().slice(0, 10);
  const verdict = (held) => (held === true ? 'held' : held === false ? 'differs' : 'to be judged by a person');
  const out = [];
  for (const r of results) out.push(`Check ${r.id}, ${r.title}: ${verdict(r.held)}. ${r.words}.`);
  out.push('');
  out.push('Evidence block for #5492 (no token, no full account number, no transaction text):');
  out.push('| Check | Date | What was seen (no secrets) | Ludy\'s assumption held? | Issue filed |');
  out.push('|---|---|---|---|---|');
  for (const r of results) out.push(`| ${r.id} ${r.title} | ${date} | ${r.words.replace(/\|/g, '/')} | ${verdict(r.held)} | |`);
  return scrub(out.join('\n'), token);
}

export function parseArgs(argv) {
  const options = { checks: [0, 1, 2, 3], limits: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--limits') options.limits = true;
    else if (arg === '--checks') {
      const value = argv[++i] ?? '';
      const parts = value.split(',').map((x) => x.trim());
      const ids = parts.map(Number);
      if (parts.some((x) => x === '') || ids.some((n) => ![0, 1, 2, 3].includes(n))) throw new Error('--checks takes a list of 0, 1, 2 and 3 (check 5 is --limits)');
      options.checks = [...new Set(ids)];
    } else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

async function main() {
  // A trailing newline or space from the way the variable was set is not part of the token.
  const token = process.env[TOKEN_VARIABLE]?.trim();
  try {
    const options = parseArgs(process.argv.slice(2));
    assertSandboxHost(process.env.SEPAY_UAT_HOST);
    if (token === undefined || token === '') throw new Error(`set ${TOKEN_VARIABLE} to the sandbox API token (it is read from the environment only)`);
    console.log(render(await runChecks({ token, ...options }), { token }));
  } catch (error) {
    console.error(scrub(error instanceof Error ? error.message : 'the run failed', token));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
