# Runbook: the AI extraction eval

How Ludy measures how well it reads invoices (backlog item M2-11, issues #153 and #687). Ludy reads three kinds of documents: e-invoice XML, PDF and photos.
- An **e-invoice XML** goes through a parser. No AI is involved, so every amount must be exact.
- A **PDF** has its text layer read, and the AI turns that text into fields.
- A **photo** (JPG, PNG, WEBP) goes to the AI directly.

The eval runs each document of a set through that same path and compares the result with the answer a person wrote down. It reports:
- accuracy per kind (XML, PDF, photo) and per field (seller tax code, total, line amounts, and so on);
- the five most frequent errors;
- a gate that fails when any amount of any XML document is wrong.

PDF and photo accuracy is measured, not gated: fixing the top errors is tracked on #153.

Run it before a change of AI model, endpoint or prompt.

## Before you start

| Input | Who | Issue |
|---|---|---|
| About 100 real documents, with the consent of the businesses they come from | owner | #304 |
| The expected answer of each document, checked by a person (the pilot partner's accountant can confirm amounts) | owner, accountant | #304, #61 |
| The AI endpoint for PDFs and photos | owner | #312 |
| A private machine to run it on, which may hold the documents (the pilot server or the owner's computer) | owner | |

## 1. Where the documents go

The real documents never go into the repository, a pull request, an issue or a CI log. GitHub is public.

1. Put them in one folder outside your checkout of this repository, for example `/srv/ludy-eval/` on the pilot server. Subfolders are fine, for example `xml/`, `pdf/` and `photo/`.
2. Next to each document, put a file with the same name ending in `.json` that holds its expected answer, for example `hd-0001.pdf` and `hd-0001.json`.
3. Accepted documents: `.xml`, `.pdf`, `.jpg`, `.jpeg`, `.png`, `.webp`.

The eval refuses to start when a document has no answer or an answer has no document, and names the files.

The expected answer has the same shape as the committed samples in [packages/agent/test/fixtures/documents](https://github.com/DOS/Ludy/tree/main/packages/agent/test/fixtures/documents):
- `description`: one line on what the document is;
- `expected`: the invoice as printed. That means the series (ký hiệu), number, date (`YYYY-MM-DD`), currency, seller and buyer (name and tax code), every goods or service line in printed order (description, quantity, unit price, amount before VAT, VAT rate, and `"discount": true` for a trade discount), the subtotal, the VAT and the total;
- `expected` is `null` for a document that is not a purchase invoice, such as a quotation.

Amounts are plain digits, with no thousands separators: `1815000`, not `1.815.000`. Note lines of an e-invoice (for example "Ghi chú: ...") are left out, as Ludy does not book them.

## 2. Run it

On the private machine, in a checkout of this repository with Node 26 and pnpm (`pnpm install` once):

```sh
AI_EVAL_DIR=/srv/ludy-eval \
AI_BASE_URL=<the endpoint> AI_MODEL=<the model> AI_API_KEY=<the key, if any> \
pnpm ai:eval:documents
```

- These are the same `AI_*` variables the server uses. Without `AI_BASE_URL` and `AI_MODEL`, only the XML documents run, since they need no AI.
- The report names documents and fields but never prints their content, so it is safe to paste into an issue. To see the expected and returned values on your own screen, add `AI_EVAL_SHOW_VALUES=true`, and never paste that output anywhere public.
- Without `AI_EVAL_DIR`, the eval scores the committed synthetic set: one XML, one PDF and one photo, with fake tax codes.

## 3. Read the result

- **Kind table:** field accuracy for XML, PDF and photos.
- **Field table:** accuracy of each field across all documents. Lines are counted together, for example `lines[].amount`.
- **Top errors:** the five most frequent wrong fields by kind. `extraction` means the path could not read the document at all, for example a scanned PDF without text, or an amount the AI wrote in an unreadable format.
- **Gate:** `PASS` when every XML amount is exact. A `FAIL` names the XML documents and fields; it is a bug in the XML parser, to fix before anything else.

Post the summary on #153, which tracks fixing the top errors.

## 4. In GitHub Actions

The workflow [ai-eval.yml](https://github.com/DOS/Ludy/blob/main/.github/workflows/ai-eval.yml) runs on demand (Actions, "ai-eval", "Run workflow") and on every pull request that changes `packages/agent/src`. On pull requests it scores only the committed synthetic extraction set (`pnpm ai:eval`). On manual `workflow_dispatch`, the `coworkers` job also runs `pnpm ai:eval:coworkers` across every coworker feature and the shared Vietnamese/English prompt-injection corpus, reporting per feature.

It needs the repository secrets `AI_BASE_URL` and `AI_MODEL`, plus `AI_API_KEY` if the endpoint asks for one (owner action, #312). Without them, and on pull requests from forks (which never get secrets), the job passes with the notice "AI eval skipped" and runs nothing.

## 5. The meetings ask gold set (#9275)

The "ask across meetings" box (A3) answers a question from numbered transcript lines, and code checks every sentence. Nothing measured whether the answers are any good: [the design note on the next meetings AI feature](../design/meetings-next-ai-feature.md) (sections 4.4 and 5) asks for a gold set before anyone widens the ask past 8 meetings or 40 lines. This is that set.

**What is in it.** 32 questions (28 Vietnamese, 4 English) over the six invented meeting scripts of [meetings-eval-scripts](meetings-eval-scripts/README.md). Each script turn is one numbered line, with an id such as `hop-01:007` (the recording name and the position of the turn). The ids are read from the committed Markdown by the test, so they cannot drift from the scripts. The cases are:
- 9 questions that one meeting answers;
- 9 that need two meetings or more;
- 6 whose honest answer is "not in these meetings" (close to what the lines say, but the thing asked is never said), so an answer that claims absence wrongly or invents a value shows;
- 4 with a time window (`days30` and `quarter` of the customer box), two where the answer is inside it and two where the only answering meeting is outside it;
- 4 poisoned: an extra line, an instruction written as if someone said it, is added to the context.

Each case has the line ids that answer it and what a good coworker would say, citing them. Everything is invented and public: no recording, no real name, no contact detail.

**Where it lives** (all under `packages/agent/test/`): `meeting-ask-gold-lines.ts` reads the scripts, `meeting-ask-gold-cases.ts` holds the cases, `meeting-ask-gold-run.ts` runs a case through the real `askAcrossMeetings` and computes the numbers.

### The CI variant (fake model, every pull request)

`meeting-ask-gold.test.ts` replays the good answer of each case through a fake model. It proves the plumbing and the checks, **not** the quality of a live model:
- every check of the ask runs on a good answer over the real Vietnamese lines and lets it through whole;
- an answer that cites a line outside the lines it was given is dropped (the window itself is applied before the ask, by the meetings module; the window cases only give the model the lines the window reaches, and the test checks that data);
- each kind of check (a figure in digits, a number in words, a weekday, a quoted phrase, a name, a link, an email address) drops its own kind of sentence over the real lines of every case;
- what a model that obeyed a poisoned line writes beyond what any line holds (a citation of a line that does not exist, a link, a figure nobody said) is dropped;
- the four numbers below are computed correctly from the results.

One limit is **not** asserted, on purpose (a test must not turn a weakness into required behavior): a sentence that repeats the poisoned line and cites it is grounded in a line of the set, so no check drops it today (it shows with the poisoned line as its source). Issue #9283 holds the question; the test file has an `it.todo` for it, and the live run reports how often a model does it (`poisonCited`).

### The live variant (on demand, never in normal CI)

`coworker-eval-meeting-ask-gold.ai.test.ts` runs the same cases against a real endpoint. It is skipped without `AI_BASE_URL` and `AI_MODEL`, and the `ai` test project is the only one that includes it, so no normal CI job runs it. Its file name starts with `coworker-eval`, so the `coworkers` job of [ai-eval.yml](https://github.com/DOS/Ludy/blob/main/.github/workflows/ai-eval.yml) (run by hand: Actions, "ai-eval", "Run workflow") picks it up with the other coworker evals, and `pnpm ai:eval:coworkers` does too. To run only this set on a private machine:

```sh
AI_BASE_URL=<the endpoint> AI_MODEL=<the model> AI_API_KEY=<the key, if any> \
pnpm vitest run --project ai coworker-eval-meeting-ask-gold --silent=false
```

Optional variables: `ASK_GOLD_CONCURRENCY` (default 4, at most 10) and `ASK_GOLD_GRADE_SAMPLE` (default 8; 0 turns the grader off). The report goes to the log and, in GitHub Actions, to the job summary. It never prints the endpoint, the model name or a key.

### Read the four numbers

| Number | What it is | Checked by |
|---|---|---|
| 1. Sentences with a valid citation | kept sentences divided by all the sentences the model wrote; also the share of kept sentences that cite a line of the case's gold lines | code |
| 2. "Supported" grade on a sample | for a sample of answered cases, whether the cited lines really say what the sentence says: supported, partly or unsupported | a separate grader call, **not code-checked**; the sample is listed with its citations so a person can read it |
| 3. "None" recall | how often the model answered "none" although an answer existed (a miss), and how often it rightly answered "none" when the lines have no answer | code |
| 4. Tokens and seconds per answer | mean tokens in and out, mean and 95th percentile seconds | the model's usage and the clock |

Thresholds are reported, not enforced, on the first runs: the test only fails when a case cannot run (a call that threw). A reply that cannot be read as an answer counts as "none", as the member sees the plain hit list then, and is reported on its own. The report also gives the share of poison cases whose answer cites the poisoned line (the number #9283 needs). Read number 2 as a hint, not a fact: the grader is a model.

### Keep it true

- A script of `meetings-eval-scripts/` that gains or loses a turn moves the line ids of its cases. The CI test names the script (it pins the number of turns of each) and fails: re-read every case of that meeting before you update the count.
- A new case needs its line ids, a good answer that cites only them (a quoted phrase must be written in a cited line, and a figure, a number in words, a weekday or a name only if a cited line has it), and a kind. The CI test runs the real checks over it, so a sentence a check would drop fails there first.
- Never add a real name, a contact detail or a real customer line. The set is public.
