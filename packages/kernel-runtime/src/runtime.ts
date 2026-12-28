// The single write path. Every state change is a typed command executed through Runtime.execute(),
// inside one transaction that enters the tenant context checked by RLS, and writes audit + outbox.
import { PostgresQueryCompiler, sql, type KyselyPlugin, type RawBuilder, type Transaction } from 'kysely';
import { createHmac, randomUUID } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { SubjectKeyError, SubjectVault, assertSubjectHashInput, parseSealed } from './subject-vault.ts';
import { keyedHash } from './keyed-hash.ts';
import type { z } from 'zod';
import { contextTaint, singleCell, type CellResolver, type Database, type Db, type MemberRole } from '@ludy/db';
import { DomainError, toDomainError } from './errors.ts';
import { eventPayloadProblem, normalizeEventPayload } from './event-payload.ts';
import { sha256Hex } from './storage.ts';

export type Risk = 'R0' | 'R1' | 'R2' | 'R3';

// What a command does (plan §4.2, §4.7 "Derived risk", #1563): none (reads or computes only), internal (a reversible
// write inside Crove), external (an effect outside Crove or visible to customers, including a queued send), financial,
// legal or irreversible. It covers everything the command's transaction does, the commands it runs included (an
// approval runs the approved command), but not what a later command does with what it leaves behind. The declared
// risk is at least the risk it derives.
export const SIDE_EFFECTS = Object.freeze(['none', 'internal', 'external', 'financial', 'legal', 'irreversible'] as const);
export type SideEffect = (typeof SIDE_EFFECTS)[number];

const RISK_ORDER: Record<Risk, number> = { R0: 0, R1: 1, R2: 2, R3: 3 };

// The lowest risk a side effect allows: financial, legal or irreversible R3; external R2; internal R1; none R0.
export function deriveRisk(sideEffect: SideEffect): Risk {
  if (sideEffect === 'financial' || sideEffect === 'legal' || sideEffect === 'irreversible') return 'R3';
  if (sideEffect === 'external') return 'R2';
  return sideEffect === 'internal' ? 'R1' : 'R0';
}

// Authenticator assurance level of the user's access token: aal2 means the session passed MFA.
export type Aal = 'aal1' | 'aal2';

// The scopes an extension token may hold, one per feature of the Ludy extension (ADR-0047 point 10, issue #2582). A
// command or query is reachable with an extension token only when it declares one of the token's scopes
// (CommandDef.extension, QueryDef.extension): every other command, query and org-less call refuses the token.
// ludy_kernel.extension_token's CHECK lists the same scopes; a new one is a migration and an entry here.
export const EXTENSION_SCOPES = Object.freeze(['meetings', 'agenda', 'notes', 'notifications'] as const);
export type ExtensionScope = (typeof EXTENSION_SCOPES)[number];

// What an extension token proved at the HTTP edge: its id and the scopes it holds. It lives only on a user actor made
// from a token, whose org the token names and the database re-checks on every transaction (checkSession).
export interface ExtensionGrant {
  tokenId: string;
  scopes: readonly string[];
  // Who the token was made for (ADR-0055 slice 2, #4515): the browser extension or Ludy Desktop. Set by the HTTP edge from the token's
  // own row (ludy_kernel.extension_token.client, which the server wrote at the exchange), never from anything a request says. Absent
  // means 'extension'. Slice 3 (desktop capture) decides the capture kind from this field.
  client?: 'extension' | 'desktop';
}

// What a meeting bot's request proved at the HTTP edge (L4b-3, #6081, ADR-0052): the bot session of its token and the one meeting that session is for. It lives only on a user actor, the recorder's own, and
// opens ONE command: a command that declares `bot` (BotAccess). Every other command, every query and every org-less call refuses the actor, before the input is read.
export interface BotGrant {
  sessionId: string;
  meetingId: string;
}

// The declaration that opens a command to a meeting bot: the name of the input field that holds the meeting id, which must equal the facet's meeting (a bot reaches its own meeting only). Commands only: no query declares it.
export interface BotAccess {
  meetingField: string;
}

// The declaration that opens a command or query to an extension token holding `scope` (or any valid extension/desktop token when `scope` is null on a command).
export interface ExtensionAccess {
  scope: ExtensionScope | null;
}

export interface ExtensionQueryAccess {
  scope: ExtensionScope;
}

// Accounting Partner Connect scopes (ADR-0070, issue #11760): a command or query is reachable by a partner OAuth actor
// only when it explicitly declares a partner scope the live partner_grant holds. Direct ledger posting (R3) is forbidden.
export const PARTNER_SCOPES = Object.freeze([
  'finance:partner:read',
  'finance:partner:dossier',
  'finance:partner:doc-request',
  'finance:partner:propose',
] as const);
export type PartnerRuntimeScope = (typeof PARTNER_SCOPES)[number];

export interface PartnerGrant {
  grantId: string;
  orgId: string;
  clientId: string;
  scopes: readonly PartnerRuntimeScope[];
}

export interface PartnerAccess {
  scope: PartnerRuntimeScope;
}

// The scopes an MCP grant may hold (ADR-0051 decision 2, issue #2975). A QUERY declares a read scope (QueryDef.mcp). A COMMAND may declare a write scope
// (CommandDef.mcp) only from the short list below, which the owner widened one scope at a time (#3227, 2026-11-14: `ludy.social.draft`, one command that creates a
// draft post for a person to review); every other command is closed to an MCP grant. ludy_kernel.agent_grant's CHECK lists the same scopes; a new one is a migration
// and an entry here.
export const MCP_READ_SCOPES = Object.freeze(['ludy.read', 'ludy.member.read'] as const);
export const MCP_WRITE_SCOPES = Object.freeze(['ludy.social.draft', 'ludy.engage.write', 'ludy.ads.draft', 'ludy.notes.draft_write'] as const);
// The write scopes that have a sealed write context to enter (ADR-0051 decision 11, #3858 slice c). A scope is listed in MCP_WRITE_SCOPES before its commands exist, so a person can consent to it and the tool list can
// be filtered by it; a command that declares a scope with no context here is refused at run time (rule `mcp_scope`), never run in another scope's context. A scope joins this list with the migration that seals its context
// and the guard branch that says what that context may write (Engage E2, #3861, for `ludy.engage.write` and `ludy.ads.draft`; #6826 for `ludy.notes.draft_write`).
export const MCP_WRITE_CONTEXT_SCOPES: readonly string[] = Object.freeze(['ludy.social.draft', 'ludy.engage.write', 'ludy.ads.draft', 'ludy.notes.draft_write']);
export const MCP_SCOPES = Object.freeze([...MCP_READ_SCOPES, ...MCP_WRITE_SCOPES] as const);
export type McpReadScope = (typeof MCP_READ_SCOPES)[number];
export type McpWriteScope = (typeof MCP_WRITE_SCOPES)[number];
export type McpScope = (typeof MCP_SCOPES)[number];

// What an MCP access token proved at the HTTP edge: the grant it belongs to, the client it was issued to (id and the name the client
// declared, which is self-declared) and the scopes the grant holds. It lives only on a user actor made from a token; the database
// re-checks the grant in every transaction (checkSession), so a revoke, a lost role or a stopped org applies to the next statement.
export interface McpGrant {
  grantId: string;
  clientId: string;
  clientName: string;
  scopes: readonly string[];
  // 'member' for a grant one member made for themself (ADR-0051 decision 2, slice 3b): it enters the sealed member-bound context
  // (ludy_kernel.enter_mcp_member_context) instead of the consenting user's own, reads in a read-only transaction and is re-entered on every request.
  // Absent or 'company': the consenting owner or admin's grant. The database holds the kind; the edge only copies it.
  kind?: 'company' | 'member';
}

// The declaration that opens a query to an MCP grant holding a read `scope` (and to no other scope).
export interface McpAccess {
  scope: McpReadScope;
}

// The declaration that opens a command to an MCP grant holding a write `scope` (and to no other scope): the grant enters its write context (a company grant only) for it.
export interface McpWriteAccess {
  scope: McpWriteScope;
  // 'run' (the default): a call runs the command in the sealed write context of its scope (an R1 command, today the Social draft). 'proposal' (ADR-0051 decision 10, #3858 slice d): the command is an R2 or R3
  // command that runs only through a proposal (access 'proposal'), and a call by an MCP grant never executes it: it creates a pending proposal (kernel.mcp.propose) that a person approves in Ludy.
  // 'prepared_proposal' (Wave K3, #13208): like 'proposal', except the client passes preparer input (never a raw payload) and kernel.mcp.propose runs the server-side preparer to lock amounts, planHash, and caps.
  mode?: 'run' | 'proposal' | 'prepared_proposal';
}
// The kernel command that creates the proposal of an MCP call to a command declared with mode 'proposal': the runtime runs it in place of that command for an MCP actor, and for nobody else.
export const MCP_PROPOSE_COMMAND = 'kernel.mcp.propose';

export interface UserActor {
  type: 'user';
  userId: string;
  aal: Aal;
  // Supabase Auth session of the access token (`session_id`). Required when the runtime checks sessions.
  sessionId?: string;
  // Unix seconds of the newest second-factor `amr` entry, or null. R3 needs it within STEP_UP_MAX_AGE_S.
  mfaAt?: number | null;
  // Live check of this request's access token with Supabase Auth (ADR-0028 section 5), bound by the authenticator
  // so the token itself never travels with the actor. Resolves when Auth confirms the session's user; throws 401
  // or 503 otherwise.
  confirmLive?: () => Promise<void>;
  // Set when the request carried a Ludy extension token instead of a browser session (issue #2582). There is no
  // Supabase session then (no sessionId): the runtime checks the token itself in the request's transaction, and the
  // actor reaches only the commands and queries that declare one of its scopes. The user is the token's member, so it
  // can never do more than that member can.
  extension?: ExtensionGrant;
  // Set when the request carried an MCP access token (ADR-0051, issue #2975): the user is the consenting owner or admin, whose role the
  // database reads live for the grant, so the grant never exceeds it. There is no Supabase session. The actor reaches only the queries that
  // declare a scope the grant holds and no command at all; it is never an agent and never the person's own click (every audit and log
  // line names the grant and the client).
  mcp?: McpGrant;
  // Set when the request carried a meeting bot's session token (L4b-3, #6081): the user is the recorder who started the bot. There is no Supabase session. The actor reaches only the one command that declares
  // `bot`, for its own meeting, and never carries an extension token or an MCP grant as well; every refusal is FORBIDDEN with the rule 'bot_facet'. Every audit row names the session and says it came over the bot.
  bot?: BotGrant;
  // Set when the request carried an Accounting Partner Connect OAuth 2.1 access token (ADR-0070, #11760).
  // There is no Supabase session: the runtime re-verifies ludy_kernel.partner_grant_check in every transaction,
  // enforces strict deny-by-default command/query allowlisting via `partner: { scope }`, and forbids R3 commands.
  partner?: PartnerGrant;
}

// A position-holding agent acting in one of its runs (ADR-0029). It enters only in the worker, through
// ludy_kernel.enter_agent_context, which checks the run is live and derives everything else from the database.
export interface AgentActor {
  type: 'agent';
  agentId: string;
  runId: string;
  // Set for the Vy of one member working in the background (ADR-0049): the run enters through
  // ludy_kernel.enter_member_vy_context, whose seal carries the member's rights and no position. The database refuses an
  // org-chart agent here and a member's Vy in the org-chart entry, so a wrong flag opens nothing.
  memberVy?: true;
}

export type SystemActor = { type: 'system'; component: string };

export type Actor = UserActor | AgentActor | SystemActor;

// What enter_agent_context derived for this transaction: the agent's position, its role key (permissions come from
// it, never from tenant_member), the effective max_risk (the lower of the agent's and its template's) and whether
// the run is tainted. Never taken from the caller.
// What enter_member_vy_context derived for a member-scoped run: the member the run acts for, their base role (as
// enter_user_context seals it), the effective max_risk (R1 at most) and whether the run is tainted. Never taken from the caller.
export interface MemberVyGrant {
  agentId: string;
  runId: string;
  memberUserId: string;
  role: MemberRole;
  module: string;
  maxRisk: 'R0' | 'R1';
  tainted: boolean;
}

// Which commands and queries Vy in member mode may run (ADR-0049 decision 2): declared in addition to `access`, which must admit the
// member's base role as well. The command is R0 or R1 and, for a tainted run (every member-mode run is), only propagates the taint.
// `reads` names the queries it may read through ctx.query, for the review of the feature (the database holds the ceiling).
export interface MemberVyAccess {
  taint: 'propagate';
  reads?: readonly string[];
}

export interface AgentGrant {
  agentId: string;
  runId: string;
  positionId: string;
  roleKey: string;
  module: string;
  maxRisk: Exclude<Risk, 'R3'>;
  tainted: boolean;
}

// Which agents may run a command or query (ADR-0029 section 2). Absent means no agent may: the default for every
// command, so user-only commands (the chart, templates, budgets, kill switches, approvals, membership) never declare
// it. roles: the role keys of positions whose agent may run it, or 'any' position-holding agent (the handler then
// confines it to its own position's work).
export interface AgentAccess {
  roles: readonly string[] | 'any';
  // 'propagate': the command writes only kernel collaboration data (tasks, comments, wake-ups) whose rows carry the
  // run's taint forward, never a business record. A tainted run may run such a command at R1; every other command
  // refuses a tainted run at R1 and above (P03).
  taint?: 'propagate';
}

// What a built-in agent program gets for one run (ADR-0029 section 8): commands and queries bound to the run's agent
// actor and org. It holds no Runtime, so a program (and later a model or tool runner behind it) cannot act as another
// actor, in another org or as another run.
export interface AgentRuntime {
  readonly orgId: string;
  readonly agentId: string;
  readonly runId: string;
  execute<O = unknown>(name: string, input: unknown, options?: { idempotencyKey?: string }): Promise<O>;
  query<O = unknown>(name: string, input: unknown): Promise<O>;
}

// A built-in agent program (ADR-0029 section 8): what one run of a template does, only through its AgentRuntime.
export type AgentProgram = (agent: AgentRuntime) => Promise<void>;

// The AgentRuntime of one run: a frozen object whose methods close over the runtime and a copy of the actor.
export function agentRuntime(runtime: Runtime, orgId: string, actor: AgentActor): AgentRuntime {
  const bound: AgentActor = Object.freeze({ type: 'agent', agentId: actor.agentId, runId: actor.runId });
  return Object.freeze({
    orgId,
    agentId: bound.agentId,
    runId: bound.runId,
    execute: <O = unknown>(name: string, input: unknown, options?: { idempotencyKey?: string }) =>
      runtime.execute<O>(name, input, { actor: bound, orgId, ...(options?.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}) }),
    query: <O = unknown>(name: string, input: unknown) => runtime.query<O>(name, input, { actor: bound, orgId }),
  });
}

// What the background run of one member's Vy gets (ADR-0049): commands and queries bound to its member-scoped agent actor, org and run, as
// AgentRuntime is for an org-chart agent. It holds no Runtime, so the run cannot act as another actor, in another org or as another run.
// The facade of a member's background run: AgentRuntime without an idempotency key (the stored response of a command is a value object, which the
// audit and key rows of member mode never hold; ADR-0049 decision 4).
export interface MemberVyRuntime {
  readonly orgId: string;
  readonly agentId: string;
  readonly runId: string;
  execute<O = unknown>(name: string, input: unknown): Promise<O>;
  query<O = unknown>(name: string, input: unknown): Promise<O>;
}

// The MemberVyRuntime of one run: a frozen object whose methods close over the runtime and a copy of the actor, always flagged memberVy.
export function memberVyRuntime(runtime: Runtime, orgId: string, actor: Pick<AgentActor, 'agentId' | 'runId'>): MemberVyRuntime {
  const bound: AgentActor = Object.freeze({ type: 'agent', agentId: actor.agentId, runId: actor.runId, memberVy: true as const });
  return Object.freeze({
    orgId,
    agentId: bound.agentId,
    runId: bound.runId,
    // No idempotency key: the stored response of a command is a value object, which the audit and key rows of member mode never hold (ADR-0049
    // decision 4). A retried store is refused (VY_RUN_NOT_LIVE once the worker has closed the run), so a retry never writes a second result.
    execute: <O = unknown>(name: string, input: unknown) => runtime.execute<O>(name, input, { actor: bound, orgId }),
    query: <O = unknown>(name: string, input: unknown) => runtime.query<O>(name, input, { actor: bound, orgId }),
  });
}

// What enter_member_briefing_context derived for one morning briefing email render: the member the render reads for, their
// base role (owner, admin, or member; viewers are refused), max_risk R0, and tainted true. Never taken from the caller.
export interface MemberBriefingGrant {
  memberUserId: string;
  mailId: string;
  role: Exclude<MemberRole, 'viewer'>;
  maxRisk: 'R0';
  tainted: true;
}

// Which queries may run inside the read-only member_briefing context (ADR-0049 amendment): declared alongside `access`,
// which must admit the member's base role (viewer excluded). `reads` lists nested ctx.query names permitted from this query.
export interface MemberBriefingAccess {
  reads?: readonly string[];
}

export interface MemberBriefingOptions {
  orgId: string;
  memberUserId: string;
  mailId: string;
}

// The read-only facade of one morning briefing email render: queries bound to one org, member, and queued/sending mail row.
// Holds no execute() and no Runtime reference, so a caller cannot write or switch org, member, or mail.
export interface MemberBriefingRuntime {
  readonly orgId: string;
  readonly memberUserId: string;
  readonly mailId: string;
  query<O = unknown>(name: string, input: unknown): Promise<O>;
}

export function memberBriefingRuntime(
  runtime: Runtime,
  orgId: string,
  target: { memberUserId: string; mailId: string },
): MemberBriefingRuntime {
  const boundOrg = orgId;
  const boundUser = target.memberUserId;
  const boundMail = target.mailId;
  return Object.freeze({
    orgId: boundOrg,
    memberUserId: boundUser,
    mailId: boundMail,
    query: <O = unknown>(name: string, input: unknown) =>
      runtime.runAsMemberBriefing<O>(name, input, {
        orgId: boundOrg,
        memberUserId: boundUser,
        mailId: boundMail,
      }),
  });
}

// A copy of a command definition that names no record: the refusal audit of an MCP call to a proposal command takes its record id from nothing the client sent.
function withoutTarget(def: CommandDef<unknown, unknown>): CommandDef<unknown, unknown> {
  const { target: _target, ...rest } = def;
  return rest;
}

const RISK_RANK: Record<Risk, number> = { R0: 0, R1: 1, R2: 2, R3: 3 };

// 'members' = owner/admin/member; 'system' = system actor only;
// 'proposal' = only run by the command that approved the proposal: the proposal is in state 'approved' for this
//   command, and its executed_command_id is the calling command (kernel.proposal.approve), checked in the database;
// 'proposal_revision' = only run by the proposal editor (the command that declares `proposalEditor`) on a pending
//   proposal of the command the reviser declares in `revises` (a module reviser computing the next revision), checked
//   in the database.
export type Access = readonly MemberRole[] | 'system' | 'proposal' | 'proposal_revision';

export interface CommandDef<I = unknown, O = unknown> {
  name: string;
  input: z.ZodType<I>;
  // Input paths that hold a personal value the org seals under its subject's key (ADR-0017, #2666): `field`, `a.b` or `list[].field`. The runtime hashes,
  // audits and replays the command from a copy of the input where each of these holds "[sealed]", so the value is in no hash (audit_event.input_sha256,
  // idempotency_key.request_sha256), and it refuses to let the value leave the handler in the output (idempotency_key.response), in ctx.audit, ctx.emit and
  // ctx.activity, in a statement's parameters (a job's data, any table), in an error's message or details, or in a nested command's input. A command that
  // creates a proposal cannot declare it (the input is the stored payload): it takes values that are already sealed.
  sealedInput?: readonly string[];
  risk: Risk;
  // What it does beyond its transaction; register() refuses a command without one (#1637) and a declared risk below
  // deriveRisk(sideEffect) (#1563).
  sideEffect: SideEffect;
  access: Access;
  // A permission a user may hold through an org-wide role assignment (plan §4.6, issue #1279): a member whose role is
  // not in `access` still passes the role check when they hold it. Only with a role list as access, and only for user
  // actors; the runtime reads it in the command's own transaction (ludy_kernel.ctx_has_permission), so a revoke
  // applies from the next command, and a user without it is refused FORBIDDEN before any step-up. The handler still
  // decides per record (the approval policy for approvals).
  permission?: string;
  // 'legal_entity' (#1507): a user who holds the permission for some legal entities only (entity-scoped assignments,
  // ludy_kernel.ctx_permission_entities) passes the gate too, with those entities, and the handler must name the entity
  // it acts on through ctx.permissionEntity: one outside them is refused, and a command that names none fails (fails
  // closed) after its handler returns. Such a holder is past the gate, so an R3 command asks them for the step-up first
  // and refuses another entity after it. Default 'org': an org-wide assignment only, exactly as before. Only beside a
  // permission.
  permissionScope?: 'org' | 'legal_entity';
  target?: (input: I) => { type: string; id: string } | null;
  // Opens the command to a Ludy extension token that holds this scope (issue #2582, ADR-0047 point 10). Absent: an
  // extension token never runs it. Only a command run by users with a role list, below R3.
  extension?: ExtensionAccess;
  // Opens the command to a meeting bot's session for its own meeting (L4b-3, #6081): the one command a bot reaches. Absent: a bot never runs it. Only a user command with a role list, R1 or below, no agent, bootstrap,
  // proposal, extension, MCP, permission, sealed-input, sensitive or step-up command.
  bot?: BotAccess;
  // Opens the command to an MCP grant that holds this write scope (ADR-0051 decision 2, #3227; absent: an MCP grant never runs it). register() accepts it only for a scope of
  // MCP_WRITE_SCOPES on an R1 command that has no side effect beyond its transaction, runs for owners and admins by a role list, and is no extension, agent, member-mode,
  // bootstrap, sensitive or permission command; the database lets the sealed write context write only what its guard names.
  mcp?: McpWriteAccess;
  // Opens the command to an Accounting Partner Connect OAuth grant holding this scope (ADR-0070, #11760).
  // Absent: a partner grant never runs it. Only R0/R1 user commands with a role list (never R3 / direct ledger posting).
  partner?: PartnerAccess;
  // Declarative read-only MCP queries executed in `mcp_company` read context strictly before entering a sealed MCP write transaction (`def.mcp`),
  // gated by `SET TRANSACTION READ ONLY`, `enter_mcp_company_context`, `authorizeQuery`, `authorizeMcp`, and `refuseIfAppOff`.
  mcpPrefetch?: (input: I) => ReadonlyArray<{ query: string; input: unknown }>;
  // Org-less commands (creating an org) start without an org. `bootstrap` calls a definer that creates the
  // org with the actor as a member, or returns the org an earlier request with the same idempotency key
  // created. executeOrgless() then enters that org as the actor, so membership is checked as on every other
  // command, and writes the handler's changes, the audit row and the idempotency key in one transaction.
  // `env` says how the runtime checks sessions, for definers that also read the upstream Auth records (invites).
  bootstrap?: (trx: Transaction<Database>, actor: UserActor, input: I, idempotencyKey: string | null, env: BootstrapEnv) => Promise<string>;
  // The per-org app gate (ADR-0053): a command of an app the org switched off (or does not hold) is refused with MODULE_OFF. A command that
  // keeps what the org owes (retention, shredding, erasure, the revocation of a leaver's links, the reseal of a sealed key) declares why it
  // runs while its app is off; the default is refused. A one-line reason, listed by a test so a new one is a visible, reviewed addition.
  runsWhenOff?: string;
  // The command opens work the app's switch-off must wait for (a recording start, ADR-0053 section 4): the runtime reads the org's tenant
  // row FOR SHARE in this command's transaction, held to commit, and kernel.org.set_app holds it FOR UPDATE while it runs the app's busy
  // probe, so a switch and a start meet on the row and either order is safe. Shared holders do not block each other.
  opensBusyWork?: true;
  // access 'proposal_revision' only, and required there: the proposal command whose pending proposals this reviser
  // revises. The runtime refuses the reviser for a proposal of any other command. One reviser per proposal command;
  // the edit finds it through reviserOf() on its context, so this is the only place the pairing is written.
  revises?: string;
  // The proposal editor (#161, #216): the one command that may run a reviser. The kernel's proposal edit command
  // declares it: it locks the pending proposal and writes the revision the reviser computes. The runtime checks this
  // declaration on the calling definition, never a command name, and registers at most one editor, run by users.
  proposalEditor?: true;
  // Agents that may run it (absent: none). A command that declares it declares its writes too (#1710), and a command
  // that declares writes of a `contact` or `payment` column never declares it (P04: an agent's change of a contact
  // point, payee or bank account is reviewed, so it asks for a proposal instead); register() refuses both.
  agent?: AgentAccess;
  // Opens the command to Vy in member mode (absent: it never runs for it). The `access` roles must also admit the member's base role.
  memberVy?: MemberVyAccess;
  // What it writes (plan §4.7 "Derived risk", #1697): one entry per table its statements write, directly, through a
  // definer it calls or a trigger they fire, with the columns they set (database defaults and the columns triggers
  // derive aside). The rows the runtime writes for it (ctx.emit, ctx.activity, ctx.audit, ctx.numbering, its audit row)
  // are not listed, and a nested command declares its own. Each entry carries the classes of its table from the
  // module's manifest (tableWrite() in @ludy/kernel-contract builds it); register() refuses a column the classes do
  // not have, an unknown class, a table listed twice or an empty column list, and, on a runtime given the manifests
  // (RuntimeOptions.manifests), a table no manifest has or classes that are not its manifest's (#1710). An empty list
  // says the command writes no table (only the runtime's rows for it). An agent's proposal of the command is
  // flagged P04 when a declared column is `contact` or `payment` (read per table since #1785: a declared table that
  // holds such a column counts as written there, whichever columns the command names, and the execution check compares
  // tables, not columns), and also when the command declares no writes at all
  // (nothing says it writes none). A proposal command whose declared writes have no such column may run, as a nested
  // command at any depth, only commands that declare none either: the runtime refuses any other at execution, so a
  // nested write cannot escape P04. Events it emits are not writes: a command that handles them runs on its own, under
  // its own declaration, so such a proposal command emits, itself or through a nested command, only the events on
  // P04_CLEAN_EVENTS, whose handlers were reviewed to write no contact or payment column (#1710); no command declares
  // the outbox table (ludy_kernel.outbox_event), events are the runtime's. Nor does such a proposal command, or a
  // command run under it, declare a job table (JOB_TABLES): a job it queued would run later under its own declaration
  // (#2107).
  writes?: readonly CommandWrite[];
  // access 'proposal' only, R1 or R2 only (ADR-0029 section 6): the role keys of positions whose agents may approve
  // a proposal of this command, within their max_risk and only when the proposal's outcome names none of P03 to
  // P07 and the agent is neither an author nor in its causal chain. Absent: humans only. R3 is always human. The
  // command declares its writes, none of them a `contact` or `payment` column (P04); the old noContactOrPayment form,
  // which said so without declaring them, is gone (#1710).
  agentApprovers?: AgentApprovers;
  // access 'proposal' only: the kind its proposals carry (the Inbox renders a proposal by its kind), within the
  // command's module. Absent: the command's name. A proposal an agent asks for always takes its kind from here,
  // never from what the agent's run prepared (#435).
  proposalKind?: string;
  // One-time credential results (for example raw signing tokens whose hashes alone belong in storage) cannot be
  // replayed from ludy_kernel.idempotency_key.response: callers must omit idempotencyKey.
  noIdempotency?: true;
  handler: (ctx: CommandContext, input: I) => Promise<O>;
}

// Who may approve a proposal of a command besides humans (ADR-0029 section 6).
export interface AgentApprovers {
  roles: readonly string[];
}

// One table a command writes (CommandDef.writes): the shape of TableWrite in @ludy/kernel-contract.
export interface CommandWrite {
  // `<schema>.<table>`.
  readonly table: string;
  // The class of every column of the table, from its module's manifest.
  readonly classes: Readonly<Record<string, string>>;
  // The columns the command sets.
  readonly columns: readonly string[];
}

// The data classes of the manifests (DATA_CLASSES in @ludy/kernel-contract, which this package does not import;
// apps/kernel/test/invariant/command-writes.test.ts checks the two lists are the same).
export const WRITE_DATA_CLASSES = Object.freeze(['internal', 'pii', 'contact', 'payment', 'national_id', 'national_id_if_individual', 'sensitive'] as const);
// The classes whose write is policy P04 (plan §4.7: changing a payee, bank account or contact point).
const P04_DATA_CLASSES: readonly string[] = ['contact', 'payment'];

// The events a proposal command declared free of contact and payment writes may emit, itself or through a command it
// runs at any depth (P04, #1710). An event is not a write of the command that emits it: its handlers (a job, the outbox
// relay) run later under their own declarations, so nothing in the proposal's declaration says they write no contact or
// payment column. Deny by default: such a command emits none until an event is listed here, and an event is listed only
// with a review of every handler it reaches (the invariant suite pins this list, so a change to it is a protected-path
// change). Empty: no proposal command declares its writes yet. A frozen array, read into a set once, so nothing can add
// an event at run time. The list is not scoped to a command: an event listed is allowed for every such command.
export const P04_CLEAN_EVENTS: readonly string[] = Object.freeze([]);
const CLEAN_EVENTS: ReadonlySet<string> = new Set(P04_CLEAN_EVENTS);

// The pg-boss tables a row in which starts work later (a job, a dependency between jobs, a schedule, a subscription, a
// queue, a bulk request): a proposal command declared free of contact and payment writes, and the commands run under it,
// do not declare them, since the job they start runs under its own declaration and the proposal's says nothing of what
// it writes (#2107). The other ludy_jobs tables start nothing: queue_stats and warning are statistics and a log, instance
// is the workers' heartbeat, and version holds the leases of the maintenance passes (no job content). The invariant suite
// pins the list against the manifest, so a table a pg-boss upgrade adds is classified before it is used. Which tables
// start nothing rests on reading the vendored pg-boss schema: re-check them on every `pnpm db:vendor:pgboss` bump, a new
// pg-boss version or a new schema version of it, before the list or the manifest is changed to match.
const JOB_TABLES: ReadonlySet<string> = new Set(['ludy_jobs.job', 'ludy_jobs.job_dependency', 'ludy_jobs.schedule', 'ludy_jobs.subscription', 'ludy_jobs.queue', 'ludy_jobs.bam']);
const jobTablesOf = (writes: readonly CommandWrite[] | undefined): string[] => (writes ?? []).filter((w) => JOB_TABLES.has(w.table)).map((w) => w.table);

// What a handler may learn about a registered command (ADR-0029 section 6): enough to judge a proposal of it.
export interface CommandInfo {
  name: string;
  risk: Risk;
  access: Access;
  agentApprovers: readonly string[];
  // The kind of its proposals: the declared proposalKind, or the command's name.
  proposalKind: string;
  // Whether an agent's proposal of it is flagged P04: it declares a write of a `contact` or `payment` column, or it
  // declares no writes, so nothing says it writes none.
  contactOrPayment: boolean;
  // The MCP declaration (CommandDef.mcp) of a command a grant may call, or absent.
  mcp?: { scope: string; mode: 'run' | 'proposal' | 'prepared_proposal' };
}

export interface BootstrapEnv {
  // The session check's mode, or null when the runtime checks no sessions (tests and tools). 'db' means the
  // deployment reads Supabase Auth's own tables in the shared database.
  sessionMode: SessionStatusSource['mode'] | null;
}

export interface QueryDef<I = unknown, O = unknown> {
  name: string;
  input: z.ZodType<I>;
  access: readonly MemberRole[] | 'system';
  // Agents that may read it (absent: none).
  agent?: Pick<AgentAccess, 'roles'>;
  // Opens the query to Vy in member mode (absent: never). The `access` roles must also admit the member's base role.
  memberVy?: Pick<MemberVyAccess, 'reads'>;
  // Opens the query to the read-only render-time member_briefing context (absent: never). `access` must be a role list.
  memberBriefing?: Pick<MemberBriefingAccess, 'reads'>;
  // Opens the query to a Ludy extension token that holds this scope (absent: an extension token never reads it).
  // Only a query with a role list.
  extension?: ExtensionQueryAccess;
  // Opens the query to an MCP grant that holds this scope (ADR-0051, #2975; absent: an MCP grant never reads it). Only a query with a role
  // list that is not sensitive and not streamed, and that holds no data private to one member until the member-bound grant exists.
  mcp?: McpAccess;
  // Opens the query to an Accounting Partner Connect OAuth grant holding this scope (ADR-0070, #11760).
  // Absent: a partner grant never reads it. Only non-streamed, non-step-up queries with a role list.
  partner?: PartnerAccess;
  // A streamed read (the org export, #212): it runs only through Runtime.stream(), which hands the handler a sink for
  // its batches and opens one REPEATABLE READ, READ ONLY transaction, so every batch comes from the same snapshot.
  // Runtime.query() and ctx.query refuse it (STREAM_ONLY) after the usual context and access checks.
  stream?: true;
  // A read of data the org keeps narrow (a salary, an identity number): the kernel commits an audit row of the read in its
  // own transaction BEFORE the handler runs, and a failed audit write stops the read (plan section 4.4, "Query"). The
  // row names the actor, the query and the hash of its input, never a value. It runs only through Runtime.query() and
  // Runtime.stream(): ctx.query refuses it (SENSITIVE_ONLY), because a nested read could not be audited first.
  sensitive?: true;
  // Requires a signed-in person with aal2 and a second factor used within the last 5 minutes (policy P11),
  // checked after membership and role authorization and BEFORE any sensitive-read before_read audit row is written.
  stepUp?: boolean;
  // The record a sensitive read is about, named from its parsed input like a command's target (a person's salary is the
  // read of that person's id): the audit row's target. Absent: the row names no record. Ignored without `sensitive`.
  target?: (input: I) => { type: string; id: string } | null;
  // Facts of the read to keep in its audit row's detail, from its parsed input: names of what is read (a table), never a value or personal data. The
  // keys of the runtime's own detail (read, stage, the actor's) are kept as they are. Ignored without `sensitive`.
  auditDetail?: (input: I) => Record<string, string>; // keys and values are names (AUDIT_DETAIL_KEY, TARGET_TYPE), checked before the row is written
  // Why this read runs while its app is switched off for the org (ADR-0053), as CommandDef.runsWhenOff; the default is refused with MODULE_OFF.
  runsWhenOff?: string;
  // sink is set exactly when the query runs through Runtime.stream().
  handler: (ctx: QueryContext, input: I, sink?: QuerySink) => Promise<O>;
}

// Receives a streamed query's batches in order. The query waits for each call, so a slow consumer slows the read and
// nothing piles up in memory.
export type QuerySink = (batch: unknown) => Promise<void>;

// The answer of a lookup into another module (plan Decision 12, ADR-0031). A deployment may leave a module out
// (CROVE_MODULES), so a module that is not installed is an expected answer, not an error.
export type Lookup<O> = { status: 'ok'; value: O } | { status: 'not_installed'; module: string };

export interface QueryContext {
  trx: Transaction<Database>;
  orgId: string;
  actor: Actor;
  role: MemberRole | null;
  // Runs another registered query in the same transaction, with the same access check as Runtime.query(). A query
  // of a module the deployment ships but leaves out (RuntimeOptions.absentModules) answers not_installed; with that
  // list given, any other unknown query, a misspelled module included, is QUERY_NOT_FOUND (a caller bug). Query handlers must not write:
  // from a command they run in its writable transaction, not in Runtime.query()'s read-only one.
  query<O>(name: string, input: unknown): Promise<Lookup<O>>;
  // The registered reviser of a proposal command (the one command whose `revises` names it), or null when there is
  // none or more than one (Runtime.validate() refuses the latter at startup).
  reviserOf(command: string): string | null;
  // Set exactly when the actor is an org-chart agent.
  agent: AgentGrant | null;
  // Set exactly when the actor is the Vy of one member in the background.
  memberVy: MemberVyGrant | null;
  // Set when running inside Runtime.runAsMemberBriefing().
  memberBriefing?: MemberBriefingGrant | null;
  // Whether this runtime registered the module (CROVE_MODULES, ADR-0031), as Runtime.installed().
  installed(module: string): boolean;
  // Whether this runtime registered `module` and the org has it enabled and entitled (ADR-0053).
  appEnabled?(module: string): Promise<boolean>;
  // A registered command's risk, access and agent approvers, or null when none is registered under that name.
  command(name: string): CommandInfo | null;
  // Opens a personal value sealed under its subject's key (ctx.seal, ADR-0017): the value, or { erased: true } when the subject's key was
  // shredded. Only a user's query opens one (an agent, the system and the worker never do), and the deployment needs its credential key
  // (BROKER_NOT_CONFIGURED otherwise). `place` is where the value is stored (`<schema>.<table>.<column>`): a value read from another place does not open. `ref` is the subject the row
  // belongs to (`employee:<id>`): a value sealed under another subject fails, so a sealed text moved to another person's row never reads as theirs.
  open(sealed: string, place: string, ref: string): Promise<string | ErasedValue>;
  // open() for many values at once: one key lookup for all of them, in the order given.
  openMany(items: readonly { sealed: string; place: string; ref: string }[]): Promise<(string | ErasedValue)[]>;
}

// What a sealed value reads as once its subject's key is gone.
export interface ErasedValue {
  erased: true;
}

// A subject reference (`employee:<id>`) and the place of a sealed value (`<schema>.<table>.<column>`). A `contact:` reference is a keyed hash
// (64 hex characters), never the email or number itself: the reference is stored in the clear.
const SUBJECT_REF = /^(?:contact:[0-9a-f]{64}|(?!contact:)[a-z_]+:[A-Za-z0-9._-]{1,128})$/;
const SEAL_PLACE = /^[a-z][a-z0-9_.:-]{2,120}$/;

export interface CommandContext extends QueryContext {
  commandId: string;
  proposalId: string | null;
  // The enclosing command when running via ctx.run / ctx.tryRun, or null at the top level.
  readonly parentCommand?: string | null;
  now: Date;
  // The build this runtime runs (RuntimeOptions.build), for audit rows that record the code they ran under (plan §4.7:
  // an approval names the git SHA of its policy).
  build: string;
  emit(type: string, payload: Record<string, unknown>): Promise<string>;
  // Outbox event IDs emitted in this transaction (outer command plus nested ctx.run() calls, excluding rolled-back ctx.tryRun() calls).
  emittedEventIds?: () => readonly string[];
  // A timeline row about a record. options.legalEntityId names the legal entity the row belongs to when its record
  // names none (a month's lock, a year archive, a mail; #1725): the row is then read only in contexts whose scope holds
  // that entity. The database refuses an entity outside the writer's scope (le_scope) or other than the entity of a
  // record whose type it maps (b_legal_entity, LEGAL_ENTITY_MISMATCH). Without it a mapped record type takes its
  // record's entity and any other row is org-level.
  activity(recordType: string, recordId: string, kind: string, summary: string, options?: { legalEntityId?: string }): Promise<void>;
  // Adds fields to this command's own audit row (for example the policy outcome of an approval).
  audit(detail: Record<string, unknown>): void;
  // Names the legal entity this command acts on, for a command whose permission gate admits entity holders
  // (permissionScope 'legal_entity', #1507). A user let in for some entities only is refused FORBIDDEN for any other; a
  // user let in by role or by an org-wide permission passes for any. Such a command run by an entity holder that names
  // no entity fails once its handler returns. A no-op for every other command.
  permissionEntity(legalEntityId: string): void;
  // Seals a personal value under the key of the subject `ref` (`employee:<id>`, `member:<user_id>`, `contact:<hmac>`), creating the key when the subject has
  // none, and answers the text to store in the column at `place` (ADR-0017). Only a user's command seals (never an agent, the system or the worker); the
  // value is 1 byte to 4 KiB. Sealing is the command's own step, before its insert: no other path writes a sealed column.
  seal(ref: string, place: string, value: string): Promise<string>;
  // Re-seals already-sealed values from `fromRef` to `toRef` inside the runtime without exposing plaintext to the command handler.
  // Only a user's command may re-seal; both subject references and every place are validated, and every unwrapped data key is zeroed before returning.
  resealSubject(
    fromRef: string,
    toRef: string,
    items: readonly { sealed: string; place: string }[],
  ): Promise<string[]>;
  // Computes HMAC-SHA256 hex of `value` under a purpose-derived key from the subject `ref`'s data key (`subject_key`).
  // By default (`create: true`), creates the subject's key if missing (user owner/admin/member only). With `{ create: false }`,
  // looks up an existing key without creating one and returns null when absent or shredded.
  subjectHash(ref: string, purpose: string, value: string): Promise<string>;
  subjectHash(ref: string, purpose: string, value: string, options: { create: true }): Promise<string>;
  subjectHash(ref: string, purpose: string, value: string, options: { create: false }): Promise<string | null>;
  subjectHash(ref: string, purpose: string, value: string, options?: { create?: boolean }): Promise<string | null>;
  // A keyed hash (HMAC-SHA256 hex) of a short value, for comparing it later without reading it back (a bank account number: is it the same account, did it change). The key derives from
  // the deployment's key material for this purpose (a lowercase name, such as `supplier_bank_account.number`) and this org, so the same value gives other hashes elsewhere; it never leaves
  // the runtime. 1 byte to 4 KiB. `keyId` names an older credential key still kept (CREDENTIAL_KEY_PREVIOUS); omitted, the newest; a key the deployment no longer keeps answers 409
  // KEYED_HASH_KEY_RETIRED (make the hash again from the value). The deployment needs its credential key (BROKER_NOT_CONFIGURED otherwise). Not sealed under a subject: it survives the shred of a
  // subject's key. The value is hashed byte for byte: the caller of each purpose normalizes first (digits only for a bank number, trimmed and NFC for text). Open to every actor, so NEVER return or
  // emit a keyed hash in a command's output or an event: an agent that could compare hashes would hold an equality oracle inside the org.
  keyedHash(purpose: string, value: string, keyId?: string): string;
  // The id of the credential key ctx.keyedHash uses by default (the newest): store it next to a stored hash, so that after a key rotation a hash made under another id is re-made from the
  // value (opened from its sealed copy) and is never taken for a change of the value. BROKER_NOT_CONFIGURED when the deployment has no key.
  keyedHashKeyId(): string;
  // Runs another registered command in the same transaction (audited on its own row).
  run<O>(name: string, input: unknown, options?: { proposalId?: string }): Promise<O>;
  // Runs another registered command as run() does, inside a savepoint, for a command that goes on when that one is
  // refused (issue #429: each item of kernel.proposal.approve_many). When the nested command is refused after its
  // input parsed (a DomainError with status 403, 404, 409 or 422 from the runtime's checks or from its handler, as a
  // refused top-level command is audited, and not one of NEVER_RECOVERED) and `recover` accepts the refusal, the
  // runtime rolls the nested command back to the savepoint and answers 'refused' with a frozen copy of the refusal.
  // Once this command's handler returns, the runtime writes that command's own denied/failed audit row in this
  // transaction: the row a refused top-level run of it would get, linked to this command (detail parentCommand and
  // parentCommandId, the command_id of this command's own audit row), and under the same bound
  // (RuntimeOptions.refusalAudit). The row commits with this command, and a command that fails writes none. Any other
  // error, or a refusal `recover` declines, propagates, so the whole command fails as with run(); on every path but
  // success the nested command is rolled back to the savepoint first, so a caller that catches the error and goes on
  // keeps none of its writes. This command's nested commands run one at a time: run and tryRun both throw while
  // another nested command (run or tryRun) of this command runs. A handler that settles while any nested command still
  // runs waits for it, and if it had returned, the command fails with nothing written; once the handler
  // has settled, tryRun, run, emit, activity and audit all throw. What this does not cover: emit, activity or a direct
  // write on ctx.trx made while a tryRun runs is undone if that tryRun rolls back.
  // The row is built from a snapshot the runtime takes when it catches the refusal, before `recover` sees it, and from
  // the nested input as parsed before the nested command ran: neither the caller (with the refusal copy or the
  // original error) nor the nested handler can change it afterwards. A command can make a command it runs refuse,
  // which is that command's own refusal, but it cannot write a refusal row for a command it did not run, nor an ok row.
  tryRun<O>(name: string, input: unknown, options: TryRunOptions): Promise<TryRunResult<O>>;
  // Gapless numbering (ADR-0021 section 2, #1401), on this command's transaction.
  numbering: Numbering;
  // Returns a pre-fetched `mcp_company` read result declared on `CommandDef.mcpPrefetch`, or `undefined` when not pre-fetched.
  prefetchedQuery?: <O>(name: string, input: unknown) => Lookup<O> | undefined;
}

// Thin wrappers over the numbering definers (migration 20261103030000): the database checks the context, the legal
// entity's scope and the actor, and refuses with SQL errors the command maps or lets toDomainError map.
export interface Numbering {
  // ludy_kernel.allocate_number: the next number of the series of (legal entity, docType) and the period the
  // document date falls in, recorded as given to (targetType, targetId). The counter row stays locked until the command
  // commits (a rollback gives the number back), so call it as the last step before the document's insert. legalEntityId
  // null: the org's default entity. Refused: LEGAL_ENTITY_NOT_ALLOWED and NUMBER_SERIES_RESERVED (42501), a second
  // number for one target (23505).
  allocate(input: NumberAllocateInput): Promise<NumberAllocated>;
  // ludy_kernel.void_number: declares an allocated number void (owners and admins; the R2 command kernel.number.void).
  // Refused: NUMBER_FORBIDDEN (42501), NUMBER_ALLOCATION_NOT_FOUND (23503), NUMBER_VOID_REASON (22023), already void
  // (23505).
  void(input: NumberVoidInput): Promise<{ voidId: string }>;
}

export interface NumberAllocateInput {
  legalEntityId: string | null;
  docType: string;
  // YYYY-MM-DD, in the legal entity's calendar.
  documentDate: string;
  targetType: string;
  targetId: string;
}

export interface NumberAllocated {
  periodKey: string;
  number: number;
  allocationId: string;
}

export interface NumberVoidInput {
  allocationId: string;
  reason: string;
}

export interface TryRunOptions {
  proposalId?: string;
  // Whether this refusal of the nested command lets the calling command go on. Called only for an audited refusal
  // that is not one of NEVER_RECOVERED, with a frozen copy of it.
  recover: (refusal: DomainError) => boolean;
}

export type TryRunResult<O> = { status: 'ok'; value: O } | { status: 'refused'; refusal: DomainError };

// Status of the session behind a user actor (ADR-0028), checked in the request transaction before the
// tenant context is entered (orgId: that org, where an owner may have revoked the session for this member), and
// before org-less work (orgId: null). Throws (or raises in SQL) 401, 403 or 503; never passes a session it cannot
// vouch for. A check that passes has recorded the session in ludy_kernel.auth_session in that transaction (through
// ludy_kernel.session_check): the context token names the session and the mode, and the database refuses a session
// it has no active row for (SESSION_INVALID, 401; #1822 step 2), so a source that records nothing signs every user out.
export interface SessionStatusSource {
  readonly mode: 'db' | 'jwt' | 'off';
  // true when the per-request check does not read Supabase Auth (jwt): every R3 command run by a user then needs
  // the actor's live check (UserActor.confirmLive), and fails closed without one.
  readonly liveCheckForR3: boolean;
  check(trx: Transaction<Database>, actor: UserActor & { sessionId: string }, orgId: string | null): Promise<void>;
}

// Bound on denied/failed audit rows (issue #162, plan §4.10), per window of windowSeconds. A refusal gets its audit row
// when it is the actor's first of its (command, code) in the window, or the actor has fewer than reserve refusals (a
// share the org bound never takes away), or the actor has fewer than perActor and either the org fewer than perOrg
// or the refusal is security relevant (SECURITY_REFUSAL_CODES, or any 404). Otherwise it is only counted in
// ludy_kernel.refusal_tally.
export interface RefusalAuditLimits {
  perActor: number;
  perOrg: number;
  windowSeconds: number;
  // Default: DEFAULT_REFUSAL_AUDIT_LIMITS.reserve, or perActor when that is lower.
  reserve?: number;
}

export const DEFAULT_REFUSAL_AUDIT_LIMITS: Required<RefusalAuditLimits> = { perActor: 50, perOrg: 500, windowSeconds: 3600, reserve: 10 };
export const MAX_REFUSAL_AUDIT_LIMIT = 999_999;
export const MIN_REFUSAL_AUDIT_WINDOW_S = 60;
export const MAX_REFUSAL_AUDIT_WINDOW_S = 86_400;

// Refusals that point at a probe or a stolen session rather than a user's slip: they are audited up to the actor's
// own limit even when the org's budget is spent, so one member flooding the org cannot hide them. Every 404 after the
// org was entered counts as well (a record the actor named is not in the org, such as MEMBER_NOT_FOUND for a member
// of another org). Keep this list explicit; a code added here is audited more, never less.
export const SECURITY_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'FORBIDDEN',
  'STEP_UP_REQUIRED',
  'MFA_REQUIRED',
  'NOT_A_MEMBER',
  'MEMBER_NOT_FOUND',
]);

// A refusal noted in security_event when it comes before membership is established: any 4xx the runtime or a
// definer answered for the caller. A 5xx is a fault of Crove's, never the caller's, and is only logged.
export function isPreMembershipRefusal(refusal: DomainError): boolean {
  return refusal.status >= 400 && refusal.status < 500;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The code a security event notes for a refusal: the specific reason an MCP grant could not enter (kept out of the client's answer), else the code.
function specificRefusal(refusal: DomainError): string {
  const reason = refusal.audit?.mcpRefusal;
  return typeof reason === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(reason) ? reason : refusal.code;
}

// The database-side MCP entry refusal codes recorded in the org's audit log through ludy_kernel.mcp_entry_refusal_audit (#3249).
const MCP_ENTRY_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'MCP_GRANT_INVALID',
  'MCP_GRANT_REVOKED',
  'MCP_GRANT_EXPIRED',
  'MCP_GRANT_NOT_COMPANY',
  'MCP_GRANT_NOT_MEMBER',
  'MCP_MEMBER_GRANTS_OFF',
  'MCP_GRANT_SCOPE',
  'MCP_WRITE_READ_ONLY',
  'MCP_CONTEXT_READ_ONLY',
  'MCP_CONTEXT_API_ONLY',
  'MCP_CONTEXT_WORKER_ONLY',
]);

function mcpEntryRefusalCode(refusal: DomainError): string | null {
  const reason = refusal.audit?.mcpRefusal;
  if (typeof reason === 'string' && MCP_ENTRY_REFUSAL_CODES.has(reason)) return reason;
  if (MCP_ENTRY_REFUSAL_CODES.has(refusal.code)) return refusal.code;
  if (refusal.code === 'FORBIDDEN' && refusal.details?.rule === 'mcp_scope') return 'MCP_GRANT_SCOPE';
  return null;
}

export function isSecurityRefusal(refusal: DomainError): boolean {
  return refusal.status === 404 || SECURITY_REFUSAL_CODES.has(refusal.code);
}

// Same ranges as ludy_kernel.refusal_tally_note, which refuses anything else.
export function validateRefusalAuditLimits(limits: RefusalAuditLimits): Required<RefusalAuditLimits> {
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  };
  check('refusal audit perActor', limits.perActor, 1, MAX_REFUSAL_AUDIT_LIMIT);
  check('refusal audit perOrg', limits.perOrg, 1, MAX_REFUSAL_AUDIT_LIMIT);
  check('refusal audit windowSeconds', limits.windowSeconds, MIN_REFUSAL_AUDIT_WINDOW_S, MAX_REFUSAL_AUDIT_WINDOW_S);
  const reserve = limits.reserve ?? Math.min(DEFAULT_REFUSAL_AUDIT_LIMITS.reserve, limits.perActor);
  check('refusal audit reserve', reserve, 0, limits.perActor);
  return { perActor: limits.perActor, perOrg: limits.perOrg, windowSeconds: limits.windowSeconds, reserve };
}

export interface RuntimeOptions {
  // Which database entry a company MCP grant's sealed context goes through (ADR-0051, steps S5): 'api' (default) is the API login's entry; 'worker' is the worker login's wake entry
  // (enter_mcp_wake_company_context), which only the worker's own runtime sets. It is a property of the runtime, never of an actor, so a request cannot choose it; the database
  // grants each entry to its own login alone.
  mcpEntry?: 'api' | 'worker';
  // null: no session check (tests and tools). The server always passes one (apps/kernel main.ts).
  sessions?: SessionStatusSource | null;
  // R3 commands run by a user need aal2 and a second factor in the last 5 minutes (policy P11). Default required.
  stepUp?: 'required' | 'off';
  // Bound on refusal audit rows. Default DEFAULT_REFUSAL_AUDIT_LIMITS; 'unbounded' writes a row for every refusal.
  refusalAudit?: RefusalAuditLimits | 'unbounded';
  // Modules the deployment ships but leaves out (CROVE_MODULES, ADR-0031; createKernel always passes it). ctx.query
  // into one of them answers not_installed; a query of any other unregistered module is QUERY_NOT_FOUND, so a typo is
  // never mistaken for a module that is off. Unset (tests and tools that register only some modules): every module
  // without a registered command or query answers not_installed.
  absentModules?: readonly string[];
  // The org's entitlements, the `billing` port's answer (plan Decision 10, ADR-0053): the entitlement keys the org holds, `full` for every
  // module. The per-org app gate refuses an app the org does not hold. A runtime given none holds every app for every org, so the server
  // always passes it (createKernel). The answer is cached per org for 60 seconds in this process. If the port throws or takes over 3
  // seconds, the gate fails open to the last answer for the org, `full` when it has none, and records a security event (an entitlement is a
  // commercial limit, not a safety one); the deployment's list and the org's own choice still apply.
  entitlements?: (orgId: string) => Promise<readonly string[]>;
  // The build this runtime runs: the git SHA of the image (CROVE_BUILD). Default 'dev' (a local build, tests).
  build?: string;
  // How a command's input is hashed into audit_event.input_sha256 and idempotency_key.request_sha256 (#1732).
  // 'keyed': ludy_kernel.command_input_hash, an HMAC-SHA256 under the deployment's hash key that no runtime role can
  // read, over the org of the sealed context, the actor key, the command and the canonical input ('k1:<hex>'): whoever
  // holds an exported or archived row cannot confirm a guessed input (a private note's title, ADR-0037). The default
  // (#1741), and what the server runs (apps/kernel createKernel). 'sha256': the plain SHA-256 of the canonical input,
  // as before #1732, only for tests: one that shows what the plain hash gives away, and those that seed a database
  // migrated to a version before ludy_kernel.command_input_hash exists.
  inputHash?: InputHashMode;
  // The deployment's context token key (#1822, ADR-0028 section 9): base64 of 32 to 64 random bytes, the one the
  // migration runner installed in the database. A user's context is entered with a token the runtime signs with it
  // (ludy_kernel.enter_user_context), which raw SQL on the API's login cannot make. Unset: LUDY_CONTEXT_TOKEN_KEY
  // from the environment. Without one (null, or neither) the runtime calls ludy_kernel.enter_context, which the
  // database refuses to ludy_app since step 2: a user's context is never entered without a token. The API refuses to
  // start without a key (hasContextTokenKey).
  contextTokenKey?: string | null;
  // The key that hashes the input of a sensitive read into its audit row (QueryDef.sensitive): 32 bytes derived from a
  // deployment secret that lives in the environment, never in the database (the server derives it from CREDENTIAL_KEY, apps/kernel
  // serverRuntime). The hash is HMAC-SHA256 under it ('h1:<hex>'), so whoever reads the database or an archive cannot confirm a
  // guessed input (an employee id and a month). Without a key the row stores no hash ('none'), never a plain one.
  readAuditKey?: Buffer | null;
  // Seals personal values under per-subject keys (ctx.seal, ctx.open; ADR-0017, #2640): the wrap keys derive from the credential key
  // (apps/kernel serverRuntime). Absent, null: both answer 503 BROKER_NOT_CONFIGURED.
  subjectVault?: SubjectVault | null;
  // The deployment secrets ctx.keyedHash derives its per-purpose and per-org keys from, newest first, one per credential key id this deployment opens (apps/kernel serverRuntime derives them
  // from CREDENTIAL_KEY and CREDENTIAL_KEY_PREVIOUS). Absent, empty: ctx.keyedHash answers 503 BROKER_NOT_CONFIGURED. Never stored, logged or put in an error.
  keyedHashRoots?: readonly { id: string; key: Buffer }[];
  // The tables of the module manifests (ModuleManifest['tables'] of each module, #1710). register() checks each
  // declared write (CommandDef.writes) against them: the table is a manifest's and the classes it carries are exactly
  // that manifest's, so P04 rests on the manifests rather than on classes a declaration builds by hand. Required
  // (#1772): a runtime built without them throws, whatever path built it. The server passes every enabled module's
  // (apps/kernel serverRuntime()); a runtime whose commands declare no writes may pass an empty list.
  manifests: readonly ManifestTables[];
}

// One module's tables as its manifest gives them: schema -> table -> column -> data class.
export type ManifestTables = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;

export const INPUT_HASH_MODES = ['keyed', 'sha256'] as const;
export type InputHashMode = (typeof INPUT_HASH_MODES)[number];
// The prefix of a keyed input hash. A row without it was written with the plain SHA-256 (before #1732, or by a
// runtime in 'sha256' mode). The runtime no longer reads it (#1750); it stays exported as the public marker of the
// keyed scheme, for operators and tools that inspect stored values.
export const KEYED_INPUT_HASH_PREFIX = 'k1:';

// Policy P11 (ADR-0028 section 5): a second factor used within the last 5 minutes.
export const STEP_UP_MAX_AGE_S = 300;
// Clock tolerance for an MFA timestamp from the future, as for token verification.
const CLOCK_TOLERANCE_S = 30;

export function hasFreshMfa(actor: UserActor, nowMs: number = Date.now()): boolean {
  if (actor.aal !== 'aal2' || typeof actor.mfaAt !== 'number' || !Number.isFinite(actor.mfaAt)) return false;
  const now = nowMs / 1000;
  return actor.mfaAt <= now + CLOCK_TOLERANCE_S && now - actor.mfaAt <= STEP_UP_MAX_AGE_S;
}

function stepUpRequiredError(): DomainError {
  return new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thực hiện việc này');
}

function sessionDetail(actor: UserActor): Record<string, unknown> {
  const detail: Record<string, unknown> = { aal: actor.aal, sessionId: actor.sessionId ?? null, mfaAt: actor.mfaAt ?? null };
  // Every audit row of a request made with an extension token names the token, so a device's acts can be listed.
  if (actor.extension) detail.extensionToken = actor.extension.tokenId;
  // A bot's piece is the recorder's own acts through the bot: the row says so and names the session (never the token).
  if (actor.bot) Object.assign(detail, botDetail(actor.bot));
  // An MCP call is the client's, not the person's own click: the row names the grant and the client, and says it came over MCP.
  if (actor.mcp) Object.assign(detail, mcpDetail(actor.mcp));
  // An Accounting Partner Connect call names the partner grant and client id (ADR-0070, #11760).
  if (actor.partner) Object.assign(detail, partnerDetail(actor.partner));
  return detail;
}

function partnerDetail(partner: PartnerGrant): Record<string, unknown> {
  return { partnerGrant: partner.grantId, partnerClient: partner.clientId };
}

function botDetail(bot: BotGrant): Record<string, unknown> {
  return { actorVia: 'bot', botSession: bot.sessionId };
}

function mcpDetail(mcp: McpGrant): Record<string, unknown> {
  return { mcpCall: true, mcpGrant: mcp.grantId, mcpClient: mcp.clientId, mcpClientName: mcp.clientName };
}

// A user actor made from an MCP grant reaches a query or a command only when it declares a scope the grant holds (a command only a write scope, and
// register() allows that on one narrow kind of command). Every other command is closed to it. Any other actor is not restricted here.
function authorizeMcp(access: McpAccess | McpWriteAccess | undefined, actor: Actor): void {
  if (actor.type !== 'user' || !actor.mcp) return;
  if (!access || !actor.mcp.scopes.includes(access.scope)) {
    throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP không được thực hiện việc này', { rule: 'mcp_scope' });
  }
  // Private member read scope (#7647): strictly bound to a member grant; a company grant can never invoke a ludy.member.read query.
  if (access.scope === 'ludy.member.read' && actor.mcp.kind !== 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP không được thực hiện việc này', { rule: 'mcp_scope' });
  }
  // A scope that has no sealed write context yet (MCP_WRITE_CONTEXT_SCOPES): a grant may hold it, but a command that runs directly under it is refused here, after the context was entered, so the
  // refusal is audited as the grant's (#3858, N3 of the review of slice c). A proposal-mode command needs no write context of its own scope: it creates a proposal in the proposal context.
  const write = access as McpWriteAccess;
  if ((MCP_WRITE_SCOPES as readonly string[]).includes(write.scope) && (write.mode ?? 'run') === 'run' && !MCP_WRITE_CONTEXT_SCOPES.includes(write.scope)) {
    throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP không được thực hiện việc này', { rule: 'mcp_scope' });
  }
}

const BOT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One refusal for every reason, with nothing about the call in it.
function botRefused(): DomainError {
  return new DomainError('FORBIDDEN', 403, 'Phiên bot không được thực hiện việc này', { rule: 'bot_facet' });
}

// A meeting bot's actor reaches only a command that declares `bot`, never together with an extension token or an MCP grant, and never a query or an org-less call (`access` is then undefined). It runs FIRST of
// everything on a call, before the definition is looked up and before the input is read, so a refused actor never gets a schema error that says anything about the input.
function guardBot(actor: Actor, access: BotAccess | undefined): void {
  if (actor.type !== 'user' || actor.bot === undefined) return;
  const bot = actor.bot as Partial<BotGrant> | null;
  if (actor.extension || actor.mcp || actor.partner || access === undefined || !bot || typeof bot.sessionId !== 'string' || !BOT_UUID.test(bot.sessionId) || typeof bot.meetingId !== 'string' || !BOT_UUID.test(bot.meetingId)) {
    throw botRefused();
  }
}

// After the input is parsed: the bot reaches its own meeting only.
function guardBotMeeting(actor: Actor, access: BotAccess | undefined, input: unknown): void {
  if (actor.type !== 'user' || actor.bot === undefined || access === undefined) return;
  const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>)[access.meetingField] : undefined;
  if (typeof value !== 'string' || value.toLowerCase() !== actor.bot.meetingId.toLowerCase()) throw botRefused();
}

// A user actor made from an extension token reaches a command or query only when it declares a scope the token holds
// (or `scope: null` on a command, which opens it to any valid extension or desktop token).
// Any other actor is not restricted here; a command or query that declares no extension scope is closed to a token.
function authorizeExtension(access: ExtensionAccess | undefined, actor: Actor): void {
  if (actor.type !== 'user' || !actor.extension) return;
  if (!access || (access.scope !== null && !actor.extension.scopes.includes(access.scope))) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được thực hiện việc này', { rule: 'extension_scope' });
  }
}

// Keys of a refusal audit row that only the runtime writes: the code, the policy rule, who refused with which
// session and, for a refusal caught by ctx.tryRun, the command that ran it. A command's own facts (DomainError audit)
// never set them, also when the error names no rule, the actor is a system actor, which has no session, or the
// refusal was not caught by ctx.tryRun.
// A user actor made from an Accounting Partner Connect OAuth grant reaches a command or query only when it declares
// a partner scope the grant holds (ADR-0070, #11760). Deny-by-default for every other command and query.
function authorizePartner(access: PartnerAccess | undefined, actor: Actor): void {
  if (actor.type !== 'user' || !actor.partner) return;
  if (actor.extension || actor.mcp || actor.bot || !access || !actor.partner.scopes.includes(access.scope)) {
    throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối đối tác kế toán không được thực hiện việc này', { rule: 'partner_scope' });
  }
}

const RESERVED_REFUSAL_KEYS = ['code', 'rule', 'aal', 'sessionId', 'mfaAt', 'component', 'agentRun', 'extensionToken', 'mcpCall', 'mcpGrant', 'mcpClient', 'mcpClientName', 'partnerGrant', 'partnerClient', 'parentCommand', 'parentCommandId', 'workerInstance'] as const;

// The statuses a refused command is audited for once its org was entered (executeIn, ctx.tryRun).
const AUDITED_REFUSAL_STATUSES: ReadonlySet<number> = new Set([403, 404, 409, 422]);

// Refusals ctx.tryRun never lets a command go on after, whatever its `recover` answers: they are about the actor, the
// session, the run or the request, never about one item, so the whole command fails. Every code starting with AGENT_
// or SESSION_ is one too. Keep this list explicit; a code added here is recovered less, never more.
export const NEVER_RECOVERED: ReadonlySet<string> = new Set([
  'STEP_UP_REQUIRED',
  'MFA_REQUIRED',
  'NOT_A_MEMBER',
  'USER_DISABLED',
  'UNAUTHENTICATED',
  'AUTH_UNAVAILABLE',
  'REVOKED_ACCESS_TOKEN',
  'RETRY',
  'LEASE_LOST',
  'KILL_SWITCH_ON',
  'IDEMPOTENCY_MISMATCH',
  'IDEMPOTENCY_UNSUPPORTED',
  'CONTEXT_REENTRY',
  'BUDGET_EXHAUSTED',
  'ORG_CLOSED',
]);

export function isNeverRecovered(code: string): boolean {
  return NEVER_RECOVERED.has(code) || code.startsWith('AGENT_') || code.startsWith('SESSION_');
}

// Keys of an audit row only the runtime writes (a ctx.tryRun refusal's parent command, a proposal's link from a
// command run under it, #1706), so ctx.audit never sets them.
const RESERVED_OK_KEYS = ['extensionToken', 'mcpCall', 'mcpGrant', 'mcpClient', 'mcpClientName', 'partnerGrant', 'partnerClient', 'parentCommand', 'parentCommandId', 'under_proposal', 'workerInstance'] as const;

// A JSON copy of an error's details or audit facts, frozen all the way down (what the audit row stores is JSON), or
// null when the value has no JSON form (a cycle, a BigInt).
function frozenJson(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined | null {
  if (value === undefined) return undefined;
  try {
    return deepFreeze(JSON.parse(JSON.stringify(value)) as Record<string, unknown>);
  } catch {
    return null;
  }
}

// The policy rule a refusal names, if any.
function ruleOf(error: DomainError): string | undefined {
  const rule = error.details?.rule;
  return typeof rule === 'string' ? rule : undefined;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

// The refusal ctx.tryRun hands to `recover` and to its caller: a frozen copy, so nothing they do reaches the original
// or the row.
// Details or facts without a JSON form are dropped; the rule is kept.
function frozenRefusal(error: DomainError): DomainError {
  const audit = frozenJson(error.audit);
  const copied = frozenJson(error.details);
  const rule = ruleOf(error);
  const details = copied === null ? (rule === undefined ? undefined : Object.freeze({ rule })) : copied;
  return Object.freeze(new DomainError(error.code, error.status, error.message, details, audit ? { audit } : {}));
}

// The detail of a caught refusal's row: refusalAuditDetail as JSON. When the command's facts have no JSON form, the
// row keeps what the runtime writes (code, rule, session) without them, so the refusal is still recorded.
function caughtRefusalDetail(error: DomainError, actor: Actor, ids: { command: string; nested: string; orgId: string; commandId: string }): Record<string, unknown> {
  const full = frozenJson(refusalAuditDetail(error, actor));
  if (full) return full;
  console.error(`[command ${ids.command}] TRY_RUN_REFUSAL_FACTS_DROPPED`, {
    orgId: ids.orgId,
    commandId: ids.commandId,
    nested: ids.nested,
    refusal: error.code,
    actorType: actor.type,
    actorId: actorId(actor),
  });
  const rule = ruleOf(error);
  const bare = new DomainError(error.code, error.status, error.message, rule === undefined ? undefined : { rule });
  return frozenJson(refusalAuditDetail(bare, actor)) ?? { code: error.code };
}

// The detail of a denied/failed audit row (plan §4.10): the command's facts about the refusal (for example the roles
// of a LAST_OWNER), then the code, the rule that refused when the error names one (for example P10 or P12) and,
// for a user, the session.
export function refusalAuditDetail(refusal: DomainError, actor: Actor): Record<string, unknown> {
  const detail: Record<string, unknown> = { ...refusal.audit };
  for (const key of RESERVED_REFUSAL_KEYS) delete detail[key];
  detail.code = refusal.code;
  if (typeof refusal.details?.rule === 'string') detail.rule = refusal.details.rule;
  if (actor.type === 'user') Object.assign(detail, sessionDetail(actor));
  if (actor.type === 'agent') detail.agentRun = actor.runId;
  // Vy in member mode: the write guard takes a refusal row with the keys code, rule and agentRun and no other (ADR-0049 decision 4, #2822), so a key
  // a refusal adds on its own is dropped here, never audited.
  if (actor.type === 'agent' && actor.memberVy === true) {
    for (const key of Object.keys(detail)) if (key !== 'code' && key !== 'rule' && key !== 'agentRun') delete detail[key];
  }
  return detail;
}

// The id an actor is recorded and logged under: the user, the agent, or the system component.
export function actorId(actor: Actor): string {
  if (actor.type === 'user') return actor.userId;
  if (actor.type === 'agent') return actor.agentId;
  return actor.component;
}

export function defineCommand<I, O>(def: CommandDef<I, O>): CommandDef<I, O> {
  return def;
}

export function defineQuery<I, O>(def: QueryDef<I, O>): QueryDef<I, O> {
  return def;
}

// What enter() established: the member role of a user, or the grant of an agent; neither for a system actor.
interface Entered {
  role: MemberRole | null;
  agent: AgentGrant | null;
  memberVy: MemberVyGrant | null;
  memberBriefing?: MemberBriefingGrant | null;
  // Set only by the sealed write and proposal entries of an MCP company grant (#4155): the module whose switches executeIn reads once the context is entered, so a refusal is audited as the grant's.
  mcpSwitchModule?: string;
}

// The detail an audit row of this actor carries when the command adds none: the system component, or the agent's
// run (the run ties the row to its wake-up and causal chain).
function actorDetail(actor: Actor): Record<string, unknown> {
  if (actor.type === 'system') return { component: actor.component };
  if (actor.type === 'agent') return { agentRun: actor.runId };
  if (actor.extension) return { extensionToken: actor.extension.tokenId };
  if (actor.bot) return botDetail(actor.bot);
  if (actor.mcp) return mcpDetail(actor.mcp);
  if (actor.partner) return partnerDetail(actor.partner);
  return {};
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

// Sealed input (CommandDef.sealedInput, #2666): the masked copy the hashes and audit rows are made from, the values to keep out of every other record, and
// the checks. A path is `field`, `a.b` or `list[].field`.
const SEALED_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\[\])?(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[\])?)*$/;
const SEALED_MARK = '[sealed]';
const onlyDigits = (text: string): string => text.replace(/\D/g, '');

function visitSealed(node: unknown, segments: readonly string[], visit: (holder: Record<string, unknown>, key: string) => void): void {
  const [head, ...rest] = segments;
  if (head === undefined || node === null || typeof node !== 'object') return;
  const list = head.endsWith('[]');
  const key = list ? head.slice(0, -2) : head;
  const holder = node as Record<string, unknown>;
  if (!Object.hasOwn(holder, key)) return;
  const child = holder[key];
  if (list) {
    if (!Array.isArray(child)) return;
    child.forEach((item, i) => (rest.length === 0 ? visit(child as unknown as Record<string, unknown>, String(i)) : visitSealed(item, rest, visit)));
    return;
  }
  if (rest.length === 0) visit(holder, key);
  else visitSealed(child, rest, visit);
}

// The input with every sealed path replaced by a constant: what a hash or an audit row is made from.
function maskSealed(input: unknown, paths: readonly string[] | undefined): unknown {
  if (!paths || paths.length === 0 || input === null || typeof input !== 'object') return input;
  const copy = structuredClone(input);
  for (const path of paths) visitSealed(copy, path.split('.'), (holder, key) => void (holder[key] = SEALED_MARK));
  return copy;
}

// The sealed values of an input: each as written, its digits alone when it has four or more (an identity number typed with spaces or dots), and those digits
// with their leading zeros stripped when eight or more remain (a national id that went through Number() or a bigint column). A value of fewer than four
// characters is masked but not searched for (it would match unrelated text). A path that holds an object, a list or anything but a string or a number cannot
// be searched for, so the command fails rather than run unguarded.
function sealedSetOf(input: unknown, paths: readonly string[] | undefined, inherited?: ReadonlySet<string>): ReadonlySet<string> {
  const values = new Set<string>(inherited ?? []);
  for (const path of paths ?? []) {
    visitSealed(input, path.split('.'), (holder, key) => {
      const value = holder[key];
      if (value === undefined || value === null) return;
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') throw new Error(`sealedInput ${path} holds a value that is not a string or a number`);
      const text = String(value);
      const digits = onlyDigits(text);
      if (text.length >= 4) values.add(text);
      if (digits.length >= 4) values.add(digits);
      const stripped = digits.replace(/^0+/, '');
      if (stripped.length >= 8) values.add(stripped);
    });
  }
  return values;
}

// Whether a text holds a sealed value: the value as typed, or (for a value of eight or more digits) its digits within the text's digits (a number written
// inside a longer string, a jsonb text).
function mentionsSealed(text: string, sealed: ReadonlySet<string>): boolean {
  if (sealed.size === 0 || text.length === 0) return false;
  const digits = onlyDigits(text);
  for (const value of sealed) {
    if (text.includes(value)) return true;
    if (value.length >= 8 && digits.length >= value.length && value === onlyDigits(value) && digits.includes(value)) return true;
  }
  return false;
}

// Whether a value, or anything inside it, holds a sealed value, looking at what gets stored and logged: the serialization (toJSON, toPostgres), the bytes of a
// typed array or buffer, the keys, and everything an Error carries (message, stack, cause, errors and its own properties). Deeper than 16 levels it answers
// yes: it fails closed.
function leaksSealed(value: unknown, sealed: ReadonlySet<string>, depth = 0): boolean {
  if (sealed.size === 0 || value === null || value === undefined) return false;
  if (depth > 16) return true;
  if (typeof value === 'string') return mentionsSealed(value, sealed);
  if (typeof value === 'number' || typeof value === 'bigint') return mentionsSealed(String(value), sealed);
  if (Buffer.isBuffer(value)) return mentionsSealed(value.toString('utf8'), sealed);
  if (ArrayBuffer.isView(value)) return mentionsSealed(Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8'), sealed);
  if (value instanceof Date || typeof value !== 'object') return false;
  const next = depth + 1;
  const serializers = ['toJSON', 'toPostgres'] as const;
  for (const name of serializers) {
    const fn = (value as Record<string, unknown>)[name];
    if (typeof fn === 'function') {
      let produced: unknown;
      try {
        produced = (fn as () => unknown).call(value);
      } catch {
        return true;
      }
      if (leaksSealed(produced, sealed, next)) return true;
    }
  }
  if (value instanceof Error) {
    if (leaksSealed(value.message, sealed, next) || leaksSealed(value.stack, sealed, next) || leaksSealed((value as { cause?: unknown }).cause, sealed, next)) return true;
    if (leaksSealed((value as { errors?: unknown }).errors, sealed, next)) return true;
    return Object.getOwnPropertyNames(value).some((name) => leaksSealed((value as unknown as Record<string, unknown>)[name], sealed, next));
  }
  if (Array.isArray(value)) return value.some((item) => leaksSealed(item, sealed, next));
  return Object.entries(value).some(([key, item]) => mentionsSealed(key, sealed) || leaksSealed(item, sealed, next));
}

// Refuses a statement of a command whose input has sealed values when one of its parameters (in its stored form), or its text (a literal inlined by sql.lit),
// holds such a value: a job's data, a row of any table, a jsonb written as one string.
function refuseSealedParams(command: string, sealed: ReadonlySet<string>): KyselyPlugin {
  const compiler = new PostgresQueryCompiler();
  return Object.freeze({
    transformQuery: ({ node, queryId }) => {
      const compiled = compiler.compileQuery(node, queryId);
      if (mentionsSealed(compiled.sql, sealed) || compiled.parameters.some((p) => leaksSealed(p, sealed))) {
        throw new Error(`command ${command}: a statement carries a sealed input value (sealedInput, #2666)`);
      }
      return node;
    },
    transformResult: async ({ result }) => result,
  } satisfies KyselyPlugin);
}

// An error a handler threw, with no sealed value in its message, details, audit facts, cause or stack: the caller, the refusal audit row and the logs get this
// one (a DomainError is rebuilt, so it never carries the cause).
function cleanedError(error: unknown, command: string, sealed: ReadonlySet<string>): unknown {
  if (sealed.size === 0) return error;
  const dropped = new Error(`command ${command} failed: the error quoted a sealed input value and was dropped (sealedInput, #2666)`);
  if (error instanceof DomainError) {
    const message = mentionsSealed(error.message, sealed) || leaksSealed(error.stack, sealed) ? 'Lỗi hệ thống' : error.message;
    const details = leaksSealed(error.details, sealed) ? undefined : error.details;
    const audit = leaksSealed(error.audit, sealed) ? undefined : error.audit;
    if (message === error.message && details === error.details && audit === error.audit && !leaksSealed((error as { cause?: unknown }).cause, sealed)) return error;
    return new DomainError(error.code, error.status, message, details, audit === undefined ? {} : { audit });
  }
  // Any other Error (its cause and its own properties included), or a thrown value that is not an Error: logged whole.
  return leaksSealed(error, sealed) ? dropped : error;
}

// The audit target of a command whose input has sealed values, or null when it would carry one (a uuid column's driver message quotes its value).
function safeTarget(def: CommandDef<unknown, unknown>, input: unknown): { type: string; id: string } | null {
  const target = def.target?.(input) ?? null;
  if (target === null || !def.sealedInput) return target;
  return leaksSealed(target, sealedSetOf(input, def.sealedInput)) ? null : target;
}

// register(): each sealed path resolves, through the input schema, to a string or a number (or a list of them), so a typo, an object or a transform that renames
// the field cannot give false safety.
function sealedPathProblem(schema: unknown, path: string): string | null {
  const unwrap = (node: unknown, leaf: boolean): { type: string; def: Record<string, unknown> } | null => {
    let current = node as { _zod?: { def?: Record<string, unknown> } } | undefined;
    for (let i = 0; i < 12; i += 1) {
      const def = current?._zod?.def;
      if (!def) return null;
      const type = String(def.type);
      if (['optional', 'nullable', 'default', 'prefault', 'readonly', 'nonoptional', 'catch'].includes(type)) current = def.innerType as typeof current;
      else if (type === 'pipe') {
        // A transform above the leaf may rename or reshape the parsed input: the path is not there to find.
        const out = (def.out as { _zod?: { def?: { type?: unknown } } } | undefined)?._zod?.def?.type;
        if (out === 'transform' && !leaf) return { type: 'transform', def };
        current = def.in as typeof current;
      } else return { type, def };
    }
    return null;
  };
  let node: unknown = schema;
  for (const segment of path.split('.')) {
    const list = segment.endsWith('[]');
    const key = list ? segment.slice(0, -2) : segment;
    const object = unwrap(node, false);
    if (!object || object.type !== 'object') return `${path}: ${key} is not under an object of the input schema (or a transform sits above it)`;
    const shape = object.def.shape as Record<string, unknown> | undefined;
    if (!shape || !Object.hasOwn(shape, key)) return `${path}: the input schema has no field ${key}`;
    node = shape[key];
    if (list) {
      const array = unwrap(node, false);
      if (!array || array.type !== 'array') return `${path}: ${key} is not a list`;
      node = array.def.element;
    }
  }
  const leaf = unwrap(node, true);
  if (!leaf || !['string', 'number', 'bigint'].includes(leaf.type)) return `${path}: the value is not a string or a number (it is ${leaf?.type ?? 'unknown'})`;
  return null;
}

// Idempotency keys are per user, per agent run (a key never replays another run's answer, such as an old fencing
// token) or per system component.
function actorKey(actor: Actor): string {
  return actor.type === 'agent' ? `agent:${actor.agentId}:${actor.runId}` : `${actor.type}:${actorId(actor)}`;
}

function parseInput<I>(schema: z.ZodType<I>, raw: unknown): I {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new DomainError('VALIDATION', 422, 'Dữ liệu không hợp lệ', { issues: result.error.issues.slice(0, 10) });
  }
  return result.data;
}

export interface ExecuteOptions {
  actor: Actor;
  orgId: string;
  idempotencyKey?: string;
}

export interface ExecuteOrglessOptions {
  actor: UserActor;
  idempotencyKey?: string;
}

// Logs a failure that maps to INTERNAL 500. A context error means a caller bug or an attack, never a user's mistake:
// CONTEXT_REENTRY is a second enter_context in one transaction (T10), CONTEXT_SEAL_INVALID a context or seal that
// does not verify (T11). Each gets its own alert line, `[alert] <code>`, naming the request with ids only, to alert
// on. The db layer's `[db] closing a pooled connection after <code>` is a separate line about the connection; it
// names no request.
function logInternal(where: string, error: unknown, ids: { orgId?: string | null; actor?: Actor } = {}): void {
  const code = contextTaint(error);
  if (!code) {
    console.error(`[${where}]`, error);
    return;
  }
  const actor = ids.actor;
  console.error(`[alert] ${code}`, {
    where,
    orgId: ids.orgId || null,
    actorType: actor?.type ?? null,
    actorId: actor ? actorId(actor) : null,
  });
}

// Whether the entitlement keys hold the module (plan Decision 10): `full` grants every module, otherwise one key per module id; kernel is
// always held. The one function every gate uses (packages/kernel's kernel.org.apps too).
export function entitledTo(entitlements: readonly string[], module: string): boolean {
  return module === 'kernel' || entitlements.includes('full') || entitlements.includes(module);
}

const ENTITLEMENT_TTL_MS = 60_000;
const ENTITLEMENT_TIMEOUT_MS = 3_000;
// After a failed answer the fallback is kept this long before the port is asked again, so an outage costs one wait a few seconds, not one per call.
const ENTITLEMENT_RETRY_MS = 10_000;
const ENTITLEMENT_CACHE_MAX = 5_000;

// The module a command, query or event belongs to: the part of its name before the first dot.
function moduleOf(name: string): string {
  const dot = name.indexOf('.');
  return dot === -1 ? name : name.slice(0, dot);
}

// How long a streamed query's transaction may sit idle while its sink works on a batch.
export const STREAM_IDLE_MINUTES = 10;

// A streamed query answers only through Runtime.stream(), which gives it a sink and a single snapshot.
function refuseStreamed(def: QueryDef<unknown, unknown>): void {
  if (def.stream) throw new DomainError('STREAM_ONLY', 400, `Truy vấn ${def.name} chỉ đọc theo luồng`);
}

// The type a sensitive read's audit row names its record by (QueryDef.target): a name, never free text.
const TARGET_TYPE = /^[a-z][a-z0-9_.]{0,63}$/;
// The key of a fact a query adds to its audit row (QueryDef.auditDetail).
const AUDIT_DETAIL_KEY = /^[a-z][a-z0-9_]{0,31}$/;

// A sensitive query is audited before it reads, which only Runtime.query() and Runtime.stream() do.
function refuseSensitiveLookup(def: QueryDef<unknown, unknown>): void {
  if (def.sensitive) throw new DomainError('SENSITIVE_ONLY', 400, `Truy vấn ${def.name} chỉ đọc qua cổng có ghi nhật ký`);
}

function isCellResolver(value: CellResolver | Db): value is CellResolver {
  const candidate = value as Partial<CellResolver>;
  return typeof candidate.resolveTenant === 'function' && typeof candidate.controlPlane === 'function';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A nested command of ctx.run or ctx.tryRun, resolved and with its input parsed.
interface NestedRun {
  def: CommandDef<unknown, unknown>;
  input: unknown;
  proposalId: string | null;
}

type PrefetchedEntry = Lookup<unknown> | { status: 'error'; error: DomainError };

// Everything the audit row of a refusal ctx.tryRun caught is written from, taken when it was caught.
interface CaughtRefusal {
  command: string;
  code: string;
  security: boolean;
  outcome: 'denied' | 'failed';
  // The canonical input (stableStringify), which the row's input hash is computed from when it is written.
  input: string;
  target: { type: string; id: string } | null;
  proposalId: string | null;
  detail: Record<string, unknown>;
}

const WRITE_TABLE = /^(?:crove|ludy)_[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
// A column name as the manifests write them: never a pattern such as '*'.
const WRITE_COLUMN = /^[a-z_][a-z0-9_]*$/;

// The classes of every manifest table by `<schema>.<table>` (RuntimeOptions.manifests). A table in two manifests, a
// column name that is not one, or an unknown class is refused, so the runtime never starts on a manifest it misreads.
function manifestTableClasses(manifests: readonly ManifestTables[]): Map<string, Readonly<Record<string, string>>> {
  const out = new Map<string, Readonly<Record<string, string>>>();
  for (const tables of manifests) {
    for (const [schema, byTable] of Object.entries(tables)) {
      for (const [table, given] of Object.entries(byTable)) {
        const name = `${schema}.${table}`;
        if (!WRITE_TABLE.test(name)) throw new Error(`manifests: ${name} is not <schema>.<table> of a ludy_* or crove_* schema`);
        if (out.has(name)) throw new Error(`manifests: ${name} is in two manifests`);
        // A frozen copy of the own enumerable classes, read once: a later change of the manifest object, or a getter in
        // it, never reaches the check (#1710).
        const classes: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(Object.entries(given)));
        for (const [column, cls] of Object.entries(classes)) {
          if (!WRITE_COLUMN.test(column) || !(WRITE_DATA_CLASSES as readonly string[]).includes(cls)) {
            throw new Error(`manifests: ${name}.${column} has the unknown class ${String(cls)} or is not a column name`);
          }
        }
        out.set(name, classes);
      }
    }
  }
  return out;
}

// Whether two class maps name the same columns with the same classes.
function sameClasses(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((column) => Object.hasOwn(b, column) && b[column] === a[column]);
}

// Checks a command's declared writes (CommandDef.writes) against the classes they carry and against the manifests'
// (#1710, #1772), and answers the contact and payment columns among them
// (`<schema>.<table>.<column> (<class>)`), for P04.
function checkedWrites(command: string, writes: readonly CommandWrite[], manifests: ReadonlyMap<string, Readonly<Record<string, string>>>): string[] {
  const refuse = (why: string): never => {
    throw new Error(`command ${command}: declared writes ${why}`);
  };
  if (!Array.isArray(writes)) refuse('are a list of table writes');
  const tables = new Set<string>();
  const out: string[] = [];
  for (const w of writes) {
    if (typeof w !== 'object' || w === null || typeof w.table !== 'string' || !WRITE_TABLE.test(w.table)) {
      refuse(`name a table as <schema>.<table> of a ludy_* or crove_* schema (${String((w as Partial<CommandWrite> | null)?.table)})`);
    }
    if (tables.has(w.table)) refuse(`list ${w.table} twice`);
    // Events are the runtime's (ctx.emit): a command that declared the outbox could emit past the P04 gate on them.
    if (w.table === 'ludy_kernel.outbox_event' || w.table === 'crove_kernel.outbox_event') refuse('name ludy_kernel.outbox_event: events are the runtime\'s (ctx.emit), never a command\'s declared write');
    tables.add(w.table);
    if (typeof w.classes !== 'object' || w.classes === null || Array.isArray(w.classes)) refuse(`of ${w.table} carry no column classes`);
    // One copy of the own enumerable classes, read once: every check below and the P04 answer use it, so a getter or
    // a hidden key cannot answer one class to the checks and another to P04.
    const classes: Record<string, string> = Object.fromEntries(Object.entries(w.classes));
    if (Object.keys(classes).length === 0) refuse(`of ${w.table} carry no column classes`);
    for (const [column, cls] of Object.entries(classes)) {
      if (!WRITE_COLUMN.test(column)) refuse(`of ${w.table} carry classes for ${column}, which is not a column name`);
      if (!(WRITE_DATA_CLASSES as readonly string[]).includes(cls)) refuse(`of ${w.table} give column ${column} the unknown class ${String(cls)}`);
    }
    const known = manifests.get(w.table);
    if (!known) refuse(`name ${w.table}, a table no module manifest has`);
    if (!sameClasses(classes, known as Readonly<Record<string, string>>)) refuse(`of ${w.table} carry classes that are not its manifest's (build the write with tableWrite())`);
    if (!Array.isArray(w.columns) || w.columns.length === 0) refuse(`of ${w.table} name no column`);
    const seen = new Set<string>();
    for (const column of w.columns) {
      if (typeof column !== 'string' || !Object.hasOwn(classes, column)) refuse(`name ${w.table}.${String(column)}, a column its classes do not have`);
      if (seen.has(column)) refuse(`name ${w.table}.${column} twice`);
      seen.add(column);
      const cls = classes[column] as string;
      if (P04_DATA_CLASSES.includes(cls)) out.push(`${w.table}.${column} (${cls})`);
    }
    // The runtime checks what a command writes per table, not per column (#1710): a declared table that holds a
    // contact or payment column counts as written there too, whichever of its columns the command names.
    const unnamed = Object.entries(classes).filter(([column, cls]) => P04_DATA_CLASSES.includes(cls) && !seen.has(column));
    if (unnamed.length > 0 && !out.some((entry) => entry.startsWith(`${w.table}.`))) {
      out.push(`${w.table} (holds ${unnamed.map(([column, cls]) => `${column} (${cls})`).join(', ')}; writes are checked per table)`);
    }
  }
  return out;
}

// A copy of a plain object (its prototype Object.prototype or null) whose own properties are all enumerable and
// string-keyed, each read once. Anything else would be copied with parts missing (an inherited or hidden `risk` or
// `access`), so it is refused rather than dropped (#1766).
function plainCopy(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error(`${what} is not a plain object`);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || Object.getOwnPropertyDescriptor(value, key)?.enumerable !== true) {
      throw new Error(`${what} has a hidden or symbol property ${String(key)}`);
    }
  }
  // On a null prototype: a field the definition leaves out (agent) reads undefined, whatever is later set on
  // Object.prototype.
  return Object.assign(Object.create(null) as Record<string, unknown>, value);
}

const frozenList = (value: unknown): unknown => (Array.isArray(value) ? Object.freeze([...value]) : value);

// What register() keeps of an agent access or agent approvers declaration: a frozen copy, the roles list copied too.
function snapshotAgent(value: unknown, what: string): unknown {
  if (value === undefined) return undefined;
  const copy = plainCopy(value, what);
  if (Object.hasOwn(copy, 'roles')) copy.roles = frozenList(copy.roles);
  return Object.freeze(copy);
}

// What register() keeps of a member-Vy access declaration: a frozen copy, its reads list copied too.
function snapshotMemberVy(value: unknown, what: string): unknown {
  if (value === undefined) return undefined;
  const copy = plainCopy(value, what);
  if (Object.hasOwn(copy, 'reads')) copy.reads = frozenList(copy.reads);
  return Object.freeze(copy);
}

// What register() keeps of an MCP access declaration: a frozen copy, its scope checked to be a known one.
function snapshotMcp(value: unknown, what: string, allowed: readonly string[] = MCP_READ_SCOPES): unknown {
  if (value === undefined) return undefined;
  const copy = plainCopy(value, what);
  if (typeof copy.scope !== 'string' || !allowed.includes(copy.scope)) {
    throw new Error(`${what}: the scope is one of ${allowed.join(', ')}`);
  }
  // Only a command declares a mode, and it is 'run', 'proposal' or 'prepared_proposal'.
  if (copy.mode !== undefined && (allowed !== MCP_WRITE_SCOPES || (copy.mode !== 'run' && copy.mode !== 'proposal' && copy.mode !== 'prepared_proposal'))) {
    throw new Error(`${what}: the mode, on a command only, is 'run', 'proposal' or 'prepared_proposal'`);
  }
  return Object.freeze(copy);
}

// What register() keeps of an extension access declaration: a frozen copy, its scope checked to be a known one (or null on a command).
function snapshotExtension(value: unknown, what: string, allowNull = false): unknown {
  if (value === undefined) return undefined;
  const copy = plainCopy(value, what);
  const validNull = allowNull && copy.scope === null;
  const validScope = typeof copy.scope === 'string' && (EXTENSION_SCOPES as readonly string[]).includes(copy.scope);
  if (!validNull && !validScope) {
    throw new Error(`${what}: the scope is one of ${EXTENSION_SCOPES.join(', ')}${allowNull ? ' or null' : ''}`);
  }
  return Object.freeze(copy);
}

function snapshotPartner(value: unknown, what: string): unknown {
  if (value === undefined) return undefined;
  const copy = plainCopy(value, what);
  if (typeof copy.scope !== 'string' || !(PARTNER_SCOPES as readonly string[]).includes(copy.scope) || Object.keys(copy).length !== 1) {
    throw new Error(`${what}: the scope is one of ${PARTNER_SCOPES.join(', ')}`);
  }
  return Object.freeze(copy);
}

// What register() keeps of a bot access declaration: a frozen copy whose meetingField names an input field.
function snapshotBot(value: unknown, what: string): unknown {
  const copy = plainCopy(value, what);
  if (typeof copy.meetingField !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(copy.meetingField) || Object.keys(copy).length !== 1) {
    throw new Error(`${what}: meetingField names the input field that holds the meeting id`);
  }
  return Object.freeze(copy);
}

// runsWhenOff is a one-line reason, and only where there is an app to be off for: not a kernel command, which the gate never refuses.
function checkAppFlags(label: string, def: { name: string; runsWhenOff?: unknown }): void {
  if (def.runsWhenOff === undefined) return;
  if (typeof def.runsWhenOff !== 'string' || def.runsWhenOff.trim().length < 10 || def.runsWhenOff.includes('\n')) {
    throw new Error(`${label}: runsWhenOff is a one-line reason of at least 10 characters`);
  }
  if (moduleOf(def.name) === 'kernel') throw new Error(`${label}: a kernel definition is never refused by the app gate, so it declares no runsWhenOff`);
}

// A command definition as register() checks, keeps and runs it (#1766): a frozen copy, with the policy fields it
// holds (access, agent, agentApprovers, writes) copied and frozen as well; keys it did not have stay absent. The
// handler and the other functions are kept as they are.
function snapshotCommand(def: CommandDef<any, any>): CommandDef<unknown, unknown> {
  const label = `command ${String((def as { name?: unknown } | null)?.name)}`;
  const copy = plainCopy(def, `${label}: the definition`);
  if (Object.hasOwn(copy, 'access')) copy.access = frozenList(copy.access);
  if (Array.isArray(copy.sealedInput)) copy.sealedInput = frozenList(copy.sealedInput);
  if (Object.hasOwn(copy, 'agent')) copy.agent = snapshotAgent(copy.agent, `${label}: agent`);
  if (Object.hasOwn(copy, 'agentApprovers')) copy.agentApprovers = snapshotAgent(copy.agentApprovers, `${label}: agentApprovers`);
  if (Object.hasOwn(copy, 'memberVy')) copy.memberVy = snapshotMemberVy(copy.memberVy, `${label}: memberVy`);
  if (Object.hasOwn(copy, 'extension')) copy.extension = snapshotExtension(copy.extension, `${label}: extension`, true);
  if (Object.hasOwn(copy, 'bot')) copy.bot = snapshotBot(copy.bot, `${label}: bot`);
  if (Object.hasOwn(copy, 'mcp')) copy.mcp = snapshotMcp(copy.mcp, `${label}: mcp`, MCP_WRITE_SCOPES);
  if (Object.hasOwn(copy, 'partner')) copy.partner = snapshotPartner(copy.partner, `${label}: partner`);
  if (Array.isArray(copy.writes)) {
    copy.writes = Object.freeze(
      copy.writes.map((w: unknown, i: number) => {
        // Not an object: checkedWrites() refuses it with its own message.
        if (typeof w !== 'object' || w === null) return w;
        const write = plainCopy(w, `${label}: declared write ${i}`);
        write.columns = frozenList(write.columns);
        if (typeof write.classes === 'object' && write.classes !== null && !Array.isArray(write.classes)) {
          write.classes = Object.freeze(plainCopy(write.classes, `${label}: the classes of declared write ${i}`));
        }
        return Object.freeze(write);
      }),
    );
  }
  return Object.freeze(copy) as unknown as CommandDef<unknown, unknown>;
}

// A query definition as register() keeps it: a frozen copy, its access and agent roles copied too.
function snapshotQuery(def: QueryDef<any, any>): QueryDef<unknown, unknown> {
  const label = `query ${String((def as { name?: unknown } | null)?.name)}`;
  const copy = plainCopy(def, `${label}: the definition`);
  if (Object.hasOwn(copy, 'access')) copy.access = frozenList(copy.access);
  if (Object.hasOwn(copy, 'agent')) copy.agent = snapshotAgent(copy.agent, `${label}: agent`);
  if (Object.hasOwn(copy, 'memberVy')) copy.memberVy = snapshotMemberVy(copy.memberVy, `${label}: memberVy`);
  if (Object.hasOwn(copy, 'memberBriefing')) copy.memberBriefing = snapshotMemberVy(copy.memberBriefing, `${label}: memberBriefing`);
  if (Object.hasOwn(copy, 'extension')) copy.extension = snapshotExtension(copy.extension, `${label}: extension`, false);
  if (Object.hasOwn(copy, 'mcp')) copy.mcp = snapshotMcp(copy.mcp, `${label}: mcp`);
  if (Object.hasOwn(copy, 'partner')) copy.partner = snapshotPartner(copy.partner, `${label}: partner`);
  return Object.freeze(copy) as unknown as QueryDef<unknown, unknown>;
}

// The declared-writes check a command runs under (#1710): its own when it declares its writes, otherwise its caller's.
interface WriteScope {
  // Runs work whose writes are not the handler's (the runtime's rows, a nested command that declares its own writes)
  // and sets them aside.
  // rolledBackOnError: the work undoes its rows when it fails (a tryRun's savepoint).
  aside<T>(work: () => Promise<T>, rolledBackOnError?: boolean): Promise<T>;
  // Runs a tryRun of a nested command that declares no writes (#1797): what it wrote counts as the caller's when it
  // commits, and is set aside when its savepoint rolls it back (PostgreSQL keeps the counts of a rolled-back
  // savepoint). `work` gets the counter its handlers' statements add to, so a statement of anyone else meanwhile is
  // seen and the command cannot be checked.
  undoneIfRolledBack<T>(work: (counter: { n: number }) => Promise<T>, rolledBack: (value: T) => boolean): Promise<T>;
  // The statements the scope's handlers issued through their ctx.trx.
  readonly statements: { n: number };
}

// Counts the statements a handler issues through its ctx.trx (raw SQL and SELECTs too, since a function a SELECT
// calls may write): once when each is compiled to run, and again when its result comes back (also for a query the
// handler compiled itself). A statement after the handler returned is refused: the check has already read the counts.
function countWrites(counters: readonly { n: number }[], closed: () => boolean, command: string): KyselyPlugin {
  const count = () => {
    for (const counter of counters) counter.n += 1;
  };
  return Object.freeze({
    transformQuery: ({ node }) => {
      if (closed()) throw new Error(`command ${command}: a statement on ctx.trx after the handler returned (#1710)`);
      count();
      return node;
    },
    transformResult: async ({ result }) => {
      count();
      return result;
    },
  } satisfies KyselyPlugin);
}

// The statements of a SQL text as PostgreSQL's lexer splits them: each with its comments taken out and its literals
// kept, split at the semicolons outside a string ('...', E'...' with backslash escapes, U&'...'), a quoted identifier
// ("..."), a dollar-quoted body ($tag$...$tag$), a line comment (--) or a block comment (/* */, nested). An identifier
// goes on over non-ASCII characters and $, as in PostgreSQL. backslashes: read a backslash as an escape in every
// string, as PostgreSQL does with standard_conforming_strings off (a handler could turn it off for its transaction).
function sqlStatements(text: string, backslashes = false): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      // PostgreSQL ends a line comment at a carriage return as well as a newline.
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      current += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      current += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const escapes = ch === "'" && (backslashes || (/[eE]$/.test(current) && !/[\w$\u0080-￿]$/.test(current.slice(0, -1))));
      let j = i + 1;
      while (j < text.length) {
        if (escapes && text[j] === '\\') j += 2;
        else if (text[j] === ch && text[j + 1] === ch) j += 2;
        else if (text[j] === ch) break;
        else j += 1;
      }
      current += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '$' && !/[\w$\u0080-￿]$/.test(current)) {
      const tag = /^\$([A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/.exec(text.slice(i));
      if (tag) {
        const close = text.indexOf(tag[0], i + tag[0].length);
        const stop = close === -1 ? text.length : close + tag[0].length;
        current += text.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      statements.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  statements.push(current);
  return statements;
}

// Why a statement would take control of the transaction from the runtime, or null. The runtime opens, commits and
// rolls back the transaction, and owns the savepoints named crove_* (a tryRun's). A handler may set, release and roll
// back to savepoints of its own (Social's digest does, around one mail), which cannot reach past the runtime's: a
// ROLLBACK TO a savepoint set before a tryRun's removes the runtime's savepoint too, and its own rollback then fails.
function transactionControl(statement: string): string | null {
  const text = statement.trim().replace(/^[(\s]+/, '').toUpperCase();
  if (/^(?:BEGIN|START|COMMIT|END|ABORT|PREPARE)\b/.test(text)) return text.split(/\s+/)[0] ?? text;
  const savepoint = /^(?:SAVEPOINT|RELEASE(?:\s+SAVEPOINT)?|ROLLBACK(?:\s+(?:WORK|TRANSACTION))?\s+TO(?:\s+SAVEPOINT)?)\s+(\S+)/.exec(text);
  if (savepoint) {
    const name = (savepoint[1] ?? '').replace(/^"|"$/g, '');
    // A name spelled with Unicode escapes (U&"...") is refused rather than decoded.
    return name.startsWith('LUDY_') || name.startsWith('CROVE_') || name.startsWith('U&') ? `a savepoint of the runtime (${name.toLowerCase()})` : null;
  }
  if (/^(?:SAVEPOINT|RELEASE|ROLLBACK)\b/.test(text)) return text.split(/\s+/)[0] ?? text;
  return null;
}

// Refuses a statement of a handler (or a query) that takes control of the transaction (#1831, transactionControl).
// It reads the query as it will run: compiled to SQL, values as placeholders, every statement of it as PostgreSQL's
// lexer splits them (the simple query protocol runs several), once with standard strings and once with backslash
// escapes in every string, so a statement either reading finds is refused. The handler adds no plugin after this one (the
// invariant suite's scan refuses withPlugin in server sources), so the node it checks is the node that runs.
// On top, fail closed: a query is one statement (no handler needs several in one), and no statement runs once the
// handler settled (closed), whether or not its writes are checked: a refused nested command's late statement would
// otherwise land after its savepoint rolled back.
function refuseTransactionControl(command: string, closed: () => boolean = () => false): KyselyPlugin {
  const compiler = new PostgresQueryCompiler();
  return Object.freeze({
    transformQuery: ({ node, queryId }) => {
      if (closed()) throw new Error(`command ${command}: a statement on ctx.trx after the handler returned (#1831)`);
      const text = compiler.compileQuery(node, queryId).sql;
      for (const statements of [sqlStatements(text), sqlStatements(text, true)]) {
        if (statements.slice(1).some((statement) => statement.trim() !== '')) {
          throw new Error(`command ${command}: one query holds several statements, which the runtime refuses (#1831)`);
        }
        for (const statement of statements) {
          const control = transactionControl(statement);
          if (control !== null) throw new Error(`command ${command}: ${control} controls the transaction, which is the runtime's (#1831)`);
        }
      }
      return node;
    },
    transformResult: async ({ result }) => result,
  } satisfies KyselyPlugin);
}

// The rows inserted, updated and deleted so far in this transaction, per crove_* table (#1710). A partition counts
// under the table at the root of its tree (pg-boss creates one per queue at runtime, and a manifest declares the
// partitioned table: ludy_jobs.job, ludy_jobs.queue_stats; #1797). The counts need
// track_counts, which is on by default; with it off they would read zero, so the runtime refuses to go on.
async function tableWriteCounts(trx: Transaction<Database>): Promise<Map<string, number>> {
  // The counters pg_stat_xact_user_tables reads, for the crove_* tables this transaction changed only.
  const { rows } = await sql<{ counting: boolean; counts: Record<string, string> | null }>`
    SELECT pg_catalog.current_setting('track_counts') = 'on' AS counting,
      (SELECT pg_catalog.json_object_agg(t.name, t.n::text)
         FROM (SELECT rn.nspname || '.' || r.relname AS name,
                      sum(pg_catalog.pg_stat_get_xact_tuples_inserted(c.oid) + pg_catalog.pg_stat_get_xact_tuples_updated(c.oid)
                        + pg_catalog.pg_stat_get_xact_tuples_deleted(c.oid)) AS n
                 FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_class r ON r.oid = COALESCE(pg_catalog.pg_partition_root(c.oid), c.oid)
                 JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
                WHERE c.relkind = 'r' AND (pg_catalog.starts_with(rn.nspname, 'ludy_') OR pg_catalog.starts_with(rn.nspname, 'crove_'))
                GROUP BY 1) t
        WHERE t.n > 0) AS counts`.execute(trx);
  const row = rows[0];
  if (row?.counting !== true) throw new Error('the declared-writes check needs track_counts on (#1710)');
  return new Map(Object.entries(row.counts ?? {}).map(([table, n]) => [table, Number(n)]));
}

const ACCESS_KINDS: readonly string[] = ['system', 'proposal', 'proposal_revision'];
// A role list (strings), or one of the access kinds a definition may name instead.
const validAccess = (access: unknown, kinds: readonly string[]): boolean =>
  Array.isArray(access) ? access.every((role) => typeof role === 'string' && role.length > 0) : typeof access === 'string' && kinds.includes(access);

// How long a context token is good for, by the kernel's clock (#1822). The database allows 30 seconds of skew either way
// between its clock and the kernel's (ludy_kernel.enter_user_context).
export const CONTEXT_TOKEN_TTL_S = 60;

// The wall clock as this module loaded it: a test that mocks Date (vi.useFakeTimers({ toFake: ['Date'] }), a spy on
// Date.now) to move business time still signs tokens against the real time the database checks them with.
const wallClock: () => number = Date.now;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Decodes a context token key (base64, 32 to 64 bytes). The error never shows the value.
export function contextTokenKeyBytes(value: string): Buffer {
  const trimmed = value.trim();
  const bytes = /^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed) ? Buffer.from(trimmed, 'base64') : Buffer.alloc(0);
  if (bytes.length < 32 || bytes.length > 64) throw new Error('LUDY_CONTEXT_TOKEN_KEY must be base64 of 32 to 64 random bytes');
  return bytes;
}

export interface ContextTokenClaims {
  userId: string;
  // The session the kernel checked in this transaction, or null when it checked none (a runtime without a session
  // source: tests and tools).
  sessionId: string | null;
  orgId: string;
  aal: Aal;
  // Unix seconds of the newest second factor, or null.
  mfaAt: number | null;
  // The session check the kernel ran (SessionStatusSource.mode), or null (none). In db, jwt and off mode the database
  // requires the session to be recorded and active, and in db mode valid in Supabase Auth too.
  sessionCheck?: SessionStatusSource['mode'] | null;
}

// A context token (#1822, ADR-0028 section 9), signed with the deployment's key:
//   v2.<user>.<session|->.<org>.<aal1|aal2>.<mfa epoch|->.<db|jwt|off>.<exp epoch>.<hmac-sha256 hex>  (with session check)
//   v1.<user>.<session|->.<org>.<aal1|aal2>.<mfa epoch|->.<exp epoch>.<hmac-sha256 hex>              (no session check)
// Emitting v1 when no session check ran keeps tests and rolling upgrades against step-1 databases compatible;
// ludy_kernel.enter_user_context verifies both and enforces active session binding when sessionCheck is present.
export function mintContextToken(key: Uint8Array | string, claims: ContextTokenClaims, nowMs: number = wallClock()): string {
  const bytes = typeof key === 'string' ? contextTokenKeyBytes(key) : Buffer.from(key);
  const user = claims.userId.toLowerCase();
  const org = claims.orgId.toLowerCase();
  const session = claims.sessionId === null ? null : claims.sessionId.toLowerCase();
  if (!UUID.test(user) || !UUID.test(org) || (session !== null && !UUID.test(session))) throw new Error('context token: user, org and session are UUIDs');
  const aal = claims.aal === 'aal2' ? 'aal2' : 'aal1';
  // Epoch seconds, at most 12 digits as the database's pattern takes; anything else (milliseconds by mistake) is left out
  // rather than failing every request of the user.
  const mfa = typeof claims.mfaAt === 'number' && Number.isFinite(claims.mfaAt) && claims.mfaAt >= 0 && claims.mfaAt < 1e12 ? String(Math.floor(claims.mfaAt)) : '-';
  const check = claims.sessionCheck === 'db' || claims.sessionCheck === 'jwt' || claims.sessionCheck === 'off' ? claims.sessionCheck : null;
  if (check !== null && session === null) throw new Error('context token: a session check names the session it checked');
  const exp = Math.floor(nowMs / 1000) + CONTEXT_TOKEN_TTL_S;
  const message = check !== null
    ? `v2.${user}.${session ?? '-'}.${org}.${aal}.${mfa}.${check}.${exp}`
    : `v1.${user}.${session ?? '-'}.${org}.${aal}.${mfa}.${exp}`;
  return `${message}.${createHmac('sha256', bytes).update(message, 'utf8').digest('hex')}`;
}

export class Runtime {
  // The registry and the state that P04 and the agent checks read are JavaScript private fields (#), not TypeScript
  // `private`: no cast, Object.create(runtime) or assignment from outside reaches them, and the instance itself is
  // frozen once constructed, so no field or method of it can be replaced either (#1766).
  readonly #commands = new Map<string, CommandDef<unknown, unknown>>();
  readonly #queries = new Map<string, QueryDef<unknown, unknown>>();
  // Modules with at least one registered command or query: the part of a name before its first dot.
  readonly #installedModules = new Set<string>();
  // Proposal command -> the revisers registered for it, derived from `revises` (one source for the pairing).
  readonly #revisers = new Map<string, string[]>();
  // Command -> whether an agent's proposal of it is flagged P04 (CommandInfo.contactOrPayment), derived once at
  // registration from its declared writes.
  readonly #contactOrPayment = new Map<string, boolean>();
  // The classes of every manifest table (RuntimeOptions.manifests).
  readonly #manifestTables: ReadonlyMap<string, Readonly<Record<string, string>>>;
  // The context token key (RuntimeOptions.contextTokenKey), or null: never logged, never in an error.
  readonly #contextTokenKey: Buffer | null;
  // The key of the sensitive-read audit hash (RuntimeOptions.readAuditKey), or null: never logged, never in an error.
  readonly #readAuditKey: Buffer | null;
  // The roots of ctx.keyedHash (RuntimeOptions.keyedHashRoots), newest first; empty without a credential key.
  readonly #keyedHashRoots: readonly { id: string; key: Buffer }[];
  // The subject vault (RuntimeOptions.subjectVault), or null.
  readonly #subjectVault: SubjectVault | null;
  // Where each transaction opens (Decision 14): tenant work on the org's cell, org-less work on the control plane.
  readonly #cells: CellResolver;
  readonly #sessions: SessionStatusSource | null;
  private readonly stepUp: 'required' | 'off';
  private readonly refusalAudit: Required<RefusalAuditLimits> | 'unbounded';
  // null: absentModules not given, so every unregistered module counts as absent.
  readonly #absentModules: ReadonlySet<string> | null;
  private readonly build: string;
  private readonly inputHash: InputHashMode;
  // Numbers the savepoints of ctx.tryRun, so each call has its own.
  #savepointSeq = 0;
  // The billing port's function (RuntimeOptions.entitlements), or null: every app held. Its last answer per org, with when it came.
  readonly #entitlementsPort: ((orgId: string) => Promise<readonly string[]>) | null;
  readonly #entitlementCache = new Map<string, { keys: readonly string[]; at: number; failed?: boolean }>();
  // One port call at a time per org: concurrent callers share it.
  readonly #entitlementInflight = new Map<string, Promise<readonly string[]>>();
  readonly #entitlementGenerations = new Map<string, number>();
  #entitlementFailureLoggedAt = 0;
  #appsOffColumn = false;
  // appOn's answer per org, shared by the callers of one sweep.
  readonly #appsOnCache = new Map<string, { at: number; modules: Promise<ReadonlySet<string>> }>();
  #entitlementFailureNotedAt = 0;
  // The apps the org switched off as one call reads them, per entered context (one transaction), so a page of lookups reads the row once.
  readonly #appsOffMemo = new WeakMap<object, Promise<ReadonlySet<string>>>();

  // A plain Db is one cell that also holds the control plane (singleCell).
  readonly #mcpEntry: 'api' | 'worker';

  constructor(cells: CellResolver | Db, options: RuntimeOptions) {
    // Read once: the check and the copy below see the same list.
    const manifests: unknown = typeof options === 'object' && options !== null ? options.manifests : undefined;
    if (!Array.isArray(manifests)) throw new Error('RuntimeOptions.manifests: a runtime is built with the module manifests (#1772)');
    this.#cells = isCellResolver(cells) ? cells : singleCell(cells);
    // The runtime's own frozen copy of the session source, read once: changing the object passed in (its check
    // replaced by a no-op) does not turn off the ADR-0028 check here (#1766).
    const sessions = options.sessions ?? null;
    if (sessions !== null && (!['db', 'jwt', 'off'].includes(sessions.mode) || typeof sessions.check !== 'function')) {
      throw new Error('sessions: a session status source has a known mode and a check function');
    }
    this.#sessions =
      sessions === null ? null : Object.freeze({ mode: sessions.mode, liveCheckForR3: sessions.liveCheckForR3 === true, check: sessions.check.bind(sessions) });
    this.stepUp = options.stepUp ?? 'required';
    this.#mcpEntry = options.mcpEntry === 'worker' ? 'worker' : 'api';
    const refusalAudit = options.refusalAudit ?? DEFAULT_REFUSAL_AUDIT_LIMITS;
    this.refusalAudit = refusalAudit === 'unbounded' ? 'unbounded' : Object.freeze(validateRefusalAuditLimits(refusalAudit));
    this.#absentModules = options.absentModules ? new Set(options.absentModules) : null;
    if (options.entitlements !== undefined && typeof options.entitlements !== 'function') throw new Error('entitlements: the billing port function, or absent');
    this.#entitlementsPort = options.entitlements ?? null;
    this.build = options.build ?? 'dev';
    const inputHash = options.inputHash ?? 'keyed';
    if (!(INPUT_HASH_MODES as readonly string[]).includes(inputHash)) throw new Error(`unknown input hash mode ${String(inputHash)}`);
    this.inputHash = inputHash;
    this.#manifestTables = manifestTableClasses(manifests as readonly ManifestTables[]);
    const contextTokenKey = options.contextTokenKey === undefined
      ? (process.env.LUDY_CONTEXT_TOKEN_KEY?.trim() || undefined)
      : options.contextTokenKey;
    this.#contextTokenKey = contextTokenKey?.trim() ? contextTokenKeyBytes(contextTokenKey) : null;
    this.#readAuditKey = options.readAuditKey ? Buffer.from(options.readAuditKey) : null;
    this.#keyedHashRoots = (options.keyedHashRoots ?? []).map((root) => ({ id: root.id, key: Buffer.from(root.key) }));
    this.#subjectVault = options.subjectVault ?? null;
    Object.freeze(this);
  }

  // How sessions are checked (see BootstrapEnv), for org-less reads that apply the same upstream checks as a command.
  get sessionMode(): SessionStatusSource['mode'] | null {
    return this.#sessions?.mode ?? null;
  }

  // Whether the runtime has a context token key (#1822): the API refuses to start without one.
  get hasContextTokenKey(): boolean {
    return this.#contextTokenKey !== null;
  }

  // Whether the database's current context token key is the runtime's, through ludy_kernel.context_token_valid (a
  // signature check only, no context): the API's boot check. False without a key.
  async contextTokenKeyInstalled(): Promise<boolean> {
    if (this.#contextTokenKey === null) return false;
    const nil = '00000000-0000-4000-8000-000000000000';
    const token = mintContextToken(this.#contextTokenKey, { userId: nil, sessionId: null, orgId: nil, aal: 'aal1', mfaAt: null });
    const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.context_token_valid(${token}) AS ok`.execute(this.#cells.controlPlane());
    return rows[0]?.ok === true;
  }

  // What the reseal pass of the subject keys (#2643) may do with the subject vault, and no more: the key ids the vault opens and one wrapped key wrapped again under the current key.
  // The vault itself stays private, so no caller gets an unwrap, an open or a data key out of this; null without a vault. The worker's runtime is built like the API's (serverRuntime),
  // so the pass wraps under the key the API opens.
  get subjectKeyReseal(): { keyId: string; keyIds: string[]; rewrap: (orgId: string, subjectId: string, keyId: string, wrapped: Buffer) => { keyId: string; wrapped: Buffer } } | null {
    const vault = this.#subjectVault;
    if (!vault) return null;
    return { keyId: vault.keyId, keyIds: vault.keyIds, rewrap: (orgId, subjectId, keyId, wrapped) => vault.rewrap(orgId, subjectId, keyId, wrapped) };
  }

  // Checks each definition on its own; validate() checks how they fit together once every module is registered.
  register(defs: { commands?: CommandDef<any, any>[]; queries?: QueryDef<any, any>[] }): this {
    for (const given of defs.commands ?? []) {
      // The runtime checks, stores and later runs this frozen copy, never the caller's object, so a definition changed
      // after it registers (agent access set on a contact writer, a getter that answers differently later) changes
      // nothing: P04 and authorizeAgent read the same values (#1766).
      const c = snapshotCommand(given);
      if (typeof c.name !== 'string' || c.name.length === 0) throw new Error('a command is named');
      if (this.#commands.has(c.name)) throw new Error(`duplicate command ${c.name}`);
      // Every check below reads risk and access, and so do the agent and role checks when it runs.
      // A string: hasOwn alone would take an object whose toString() names a risk, which the agent checks compare
      // with === and would not see as R2 or R3.
      if (typeof c.risk !== 'string' || !Object.hasOwn(RISK_ORDER, c.risk)) throw new Error(`command ${c.name}: unknown risk ${String(c.risk)}`);
      if (!validAccess(c.access, ACCESS_KINDS)) throw new Error(`command ${c.name}: access is a role list or one of ${ACCESS_KINDS.join(', ')}`);
      if (c.agent !== undefined && (!validAccess(c.agent.roles, ['any']) || (c.agent.taint !== undefined && c.agent.taint !== 'propagate'))) {
        throw new Error(`command ${c.name}: agent access names a role list or 'any', and taint is 'propagate' or absent`);
      }
      checkAppFlags(`command ${c.name}`, c);
      // An org-less command runs before there is an org to gate, so only the kernel's (org creation) may be one.
      if (c.bootstrap !== undefined && moduleOf(c.name) !== 'kernel') throw new Error(`command ${c.name}: an org-less (bootstrap) command is a kernel command: the app gate cannot read an org it runs before`);
      if (c.opensBusyWork !== undefined && (c.opensBusyWork !== true || moduleOf(c.name) === 'kernel' || c.runsWhenOff !== undefined)) {
        throw new Error(`command ${c.name}: opensBusyWork is true, on a command of an app (not kernel) that is not also runsWhenOff`);
      }
      // Every command says what it does beyond its transaction (#1637): the risk it derives is the floor of its own.
      if (typeof c.sideEffect !== 'string' || !(SIDE_EFFECTS as readonly string[]).includes(c.sideEffect)) {
        throw new Error(`command ${c.name}: declares no side effect or an unknown one (${String(c.sideEffect)}); one of ${SIDE_EFFECTS.join(', ')}`);
      }
      const derived = deriveRisk(c.sideEffect);
      if (RISK_ORDER[c.risk] < RISK_ORDER[derived]) {
        throw new Error(`command ${c.name}: declared risk ${c.risk} is below ${derived}, the risk its side effect '${c.sideEffect}' derives (plan §4.7)`);
      }
      if (c.permission !== undefined && (typeof c.access === 'string' || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(c.permission))) {
        throw new Error(`command ${c.name}: a permission is declared only beside a role list, as <module>.<name>`);
      }
      if (c.permissionScope !== undefined && (c.permission === undefined || (c.permissionScope !== 'org' && c.permissionScope !== 'legal_entity'))) {
        throw new Error(`command ${c.name}: a permission scope is 'org' or 'legal_entity', and only beside a permission`);
      }
      if ((c.access === 'proposal_revision') !== (typeof c.revises === 'string' && c.revises.length > 0)) {
        throw new Error(`command ${c.name}: a reviser (access 'proposal_revision') names the command it revises, and only a reviser does`);
      }
      if (c.sealedInput !== undefined) {
        if (!Array.isArray(c.sealedInput) || c.sealedInput.length === 0 || !c.sealedInput.every((p: unknown) => typeof p === 'string' && SEALED_PATH.test(p))) {
          throw new Error(`command ${c.name}: sealedInput lists input paths such as 'nationalId' or 'dependents[].taxCode'`);
        }
        if (c.access === 'proposal' || c.access === 'proposal_revision') {
          throw new Error(`command ${c.name}: a command that runs from a proposal cannot declare sealedInput, because its input is the stored proposal payload: it takes values that are already sealed`);
        }
        if (c.bootstrap) throw new Error(`command ${c.name}: an org-less command runs on an unguarded connection and cannot declare sealedInput`);
        for (const path of c.sealedInput as string[]) {
          const problem = sealedPathProblem(c.input, path);
          if (problem) throw new Error(`command ${c.name}: sealedInput ${problem}`);
        }
      }
      // The contact and payment columns it declares it writes (P04), or null when it declares no writes.
      const contactOrPayment = c.writes === undefined ? null : checkedWrites(c.name, c.writes, this.#manifestTables);
      // An agent runs it without review, so what it writes is declared and checked against P04 (#1710).
      if (c.agent !== undefined && contactOrPayment === null) {
        throw new Error(`command ${c.name}: an agent may run it, so it declares its writes (P04)`);
      }
      if (contactOrPayment && contactOrPayment.length > 0 && c.agent !== undefined) {
        throw new Error(`command ${c.name}: writes ${contactOrPayment.join(', ')}, so no agent may run it (P04: an agent asks for a proposal instead)`);
      }
      // A proposal command declared free of contact and payment writes starts no job of its own: the job runs under its
      // own declaration, so nothing in the proposal's says what it writes (#2107).
      if (c.access === 'proposal' && contactOrPayment && contactOrPayment.length === 0) {
        const jobs = jobTablesOf(c.writes);
        if (jobs.length > 0) {
          throw new Error(`command ${c.name}: declares no contact or payment write (P04), so it may not declare ${jobs.join(', ')}: the job it starts runs later under its own declaration (#2107)`);
        }
      }
      // Vy in member mode runs it without review, in the member's name: a role list as access (the member's role must be in it), R0 or R1, the
      // taint propagated, its writes declared and free of contact and payment columns (P04), and neither an extension command nor an org-less one.
      if (c.memberVy !== undefined) {
        const mvJobs = jobTablesOf(c.writes);
        if (mvJobs.length > 0) {
          throw new Error(`command ${c.name}: Vy in member mode starts no job (${mvJobs.join(', ')} is not guarded by the member-mode write guard)`);
        }
        const mv = c.memberVy as { taint?: unknown };
        // Only the kernel's own member_vy commands: the write guard lets a member-mode audit row name no other command (ADR-0049 decision 2: no
        // task, approval or other module's command declares it).
        if (!c.name.startsWith('kernel.member_vy.')) {
          throw new Error(`command ${c.name}: only a kernel.member_vy.* command declares memberVy (ADR-0049 decision 2)`);
        }
        if (!Array.isArray(c.access) || (c.risk !== 'R0' && c.risk !== 'R1') || mv.taint !== 'propagate' || c.extension !== undefined || c.bootstrap !== undefined) {
          throw new Error(`command ${c.name}: Vy in member mode runs only a command with a role list as access, at R0 or R1, that propagates the taint (memberVy.taint 'propagate'), is no extension command and creates no org (ADR-0049 decision 2)`);
        }
        if (contactOrPayment === null) throw new Error(`command ${c.name}: Vy in member mode may run it, so it declares its writes (P04)`);
        if (contactOrPayment.length > 0) {
          throw new Error(`command ${c.name}: writes ${contactOrPayment.join(', ')}, so Vy in member mode may not run it (P04: it asks for a proposal instead)`);
        }
      }
      if ((c as { memberBriefing?: unknown }).memberBriefing !== undefined) {
        throw new Error(`command ${c.name}: member_briefing is strictly read-only and runs no commands (ADR-0049)`);
      }
      // An MCP grant runs a command only when it declares a write scope (ADR-0051 decision 2, #3227), and only the narrow kind the sealed write context can run: an R1 command with
      // no side effect beyond its transaction, for owners and admins by a role list, that is no extension, agent, member-mode, bootstrap, sensitive or permission command, takes
      // no sealed input and runs under no proposal.
      if ((c as { mcp?: unknown }).mcp !== undefined) {
        snapshotMcp((c as { mcp?: unknown }).mcp, `command ${c.name}: mcp`, MCP_WRITE_SCOPES);
        const mcpMode = (c.mcp as McpWriteAccess | undefined)?.mode ?? 'run';
        if (mcpMode === 'proposal' || mcpMode === 'prepared_proposal') {
          // An R2 or R3 command that runs only through a proposal (access 'proposal'): a grant's call to it creates a pending proposal and never runs it (ADR-0051 decision 10). It names the kind its
          // proposals carry (the Inbox card), and is no extension, agent, member-mode, bootstrap, sensitive or sealed-input command. Who may approve it is the approval policy's (a command with none has no approver).
          if (
            c.access !== 'proposal' ||
            (c.risk !== 'R2' && c.risk !== 'R3') ||
            typeof c.proposalKind !== 'string' ||
            c.proposalKind.length === 0 ||
            c.extension !== undefined ||
            c.agent !== undefined ||
            c.memberVy !== undefined ||
            c.bootstrap !== undefined ||
            c.sealedInput !== undefined ||
            (c as { sensitive?: unknown }).sensitive !== undefined
          ) {
            throw new Error(`command ${c.name}: an MCP grant reaches a command of mode 'proposal' only when it is an R2 or R3 command that runs through a proposal (access 'proposal') and names its proposalKind, and is no extension, agent, member-mode, bootstrap, sensitive or sealed-input command (ADR-0051 decision 10)`);
          }
        } else {
          const roles = c.access as readonly string[];
          if (
            !Array.isArray(c.access) ||
            roles.length === 0 ||
            roles.some((r) => r !== 'owner' && r !== 'admin') ||
            c.risk !== 'R1' ||
            c.sideEffect !== 'internal' ||
            c.extension !== undefined ||
            c.agent !== undefined ||
            c.memberVy !== undefined ||
            c.bootstrap !== undefined ||
            c.permission !== undefined ||
            c.sealedInput !== undefined ||
            (c as { sensitive?: unknown }).sensitive !== undefined
          ) {
            throw new Error(`command ${c.name}: an MCP grant runs only an R1 command with no side effect, whose access is owner and admin and that is no extension, agent, member-mode, bootstrap, sensitive, permission or sealed-input command (ADR-0051 decision 2)`);
          }
        }
      }
      if (c.mcpPrefetch !== undefined) {
        if (typeof c.mcpPrefetch !== 'function' || c.mcp === undefined || (c.mcp.mode ?? 'run') !== 'run') {
          throw new Error(`command ${c.name}: mcpPrefetch must be a function and is declared only on a non-proposal MCP command (def.mcp)`);
        }
      }
      if (c.extension !== undefined && (!Array.isArray(c.access) || c.risk === 'R3' || c.agent !== undefined || c.bootstrap !== undefined)) {
        throw new Error(`command ${c.name}: an extension token reaches only a user command with a role list as access, below R3, that no agent runs and that creates no org (ADR-0047 point 10)`);
      }
      if (
        c.partner !== undefined &&
        (!Array.isArray(c.access) ||
          (c.risk !== 'R0' && c.risk !== 'R1') ||
          c.agent !== undefined ||
          c.agentApprovers !== undefined ||
          c.memberVy !== undefined ||
          c.bootstrap !== undefined ||
          c.extension !== undefined ||
          c.mcp !== undefined ||
          c.bot !== undefined ||
          c.permission !== undefined ||
          c.proposalEditor === true)
      ) {
        throw new Error(`command ${c.name}: a partner grant reaches only a user command with a role list as access, R1 or below, that is no agent, member-mode, bootstrap, extension, MCP, bot, permission or proposal-editor command (ADR-0070, #11760)`);
      }
      if (
        c.bot !== undefined &&
        (!Array.isArray(c.access) ||
          (c.risk !== 'R0' && c.risk !== 'R1') ||
          c.agent !== undefined ||
          c.agentApprovers !== undefined ||
          c.memberVy !== undefined ||
          c.bootstrap !== undefined ||
          c.extension !== undefined ||
          c.mcp !== undefined ||
          c.permission !== undefined ||
          c.sealedInput !== undefined ||
          (c as { sensitive?: unknown }).sensitive !== undefined)
      ) {
        throw new Error(`command ${c.name}: a meeting bot reaches only a user command with a role list as access, R1 or below, that is no agent, member-mode, bootstrap, extension, MCP, permission, sealed-input or sensitive command (ADR-0052, #6081)`);
      }
      if (c.agentApprovers !== undefined) {
        if (c.access !== 'proposal' || (c.risk !== 'R1' && c.risk !== 'R2')) {
          throw new Error(`command ${c.name}: agent approvers are declared only on an R1 or R2 proposal command (access 'proposal')`);
        }
        const { roles } = c.agentApprovers;
        if (!Array.isArray(roles) || roles.length === 0 || roles.some((r) => typeof r !== 'string' || r.length === 0) || contactOrPayment === null) {
          throw new Error(`command ${c.name}: agent approvers name at least one role key, and the command declares its writes (P04; the old noContactOrPayment form is gone)`);
        }
        if (contactOrPayment.length > 0) {
          throw new Error(`command ${c.name}: writes ${contactOrPayment.join(', ')}, so only humans approve its proposals (P04): it may not declare agent approvers`);
        }
        if (Object.hasOwn(c.agentApprovers, 'noContactOrPayment')) {
          throw new Error(`command ${c.name}: agent approvers no longer take noContactOrPayment (#1710): the declared writes say what the command writes`);
        }
      }
      if (c.proposalKind !== undefined) {
        const kind = c.proposalKind;
        if (c.access !== 'proposal' || typeof kind !== 'string' || kind.length > 100 || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(kind) || moduleOf(kind) !== moduleOf(c.name)) {
          throw new Error(`command ${c.name}: a proposal kind is declared only on a proposal command (access 'proposal'), as <module>.<name> in its own module`);
        }
      }
      if (c.proposalEditor !== undefined) {
        if (c.proposalEditor !== true || typeof c.access === 'string') {
          throw new Error(`command ${c.name}: the proposal editor declares proposalEditor: true and is run by users (access is a role list)`);
        }
        const editor = this.proposalEditor();
        if (editor) throw new Error(`command ${c.name}: ${editor.name} is already the proposal editor`);
      }
      if (c.noIdempotency !== undefined && c.noIdempotency !== true) {
        throw new Error(`command ${c.name}: noIdempotency must be true when declared`);
      }
      if (c.noIdempotency && c.bootstrap) {
        throw new Error(`command ${c.name}: an org-less bootstrap command cannot declare noIdempotency`);
      }
      if (c.noIdempotency && (c.access === 'proposal' || c.access === 'proposal_revision')) {
        throw new Error(`command ${c.name}: a proposal or proposal_revision command cannot declare noIdempotency (proposals persist their result)`);
      }
      this.#commands.set(c.name, c as CommandDef<unknown, unknown>);
      this.#contactOrPayment.set(c.name, contactOrPayment === null || contactOrPayment.length > 0);
      this.#installedModules.add(moduleOf(c.name));
      if (c.revises) this.#revisers.set(c.revises, [...(this.#revisers.get(c.revises) ?? []), c.name]);
    }
    for (const given of defs.queries ?? []) {
      const q = snapshotQuery(given);
      if (typeof q.name !== 'string' || q.name.length === 0) throw new Error('a query is named');
      if (this.#queries.has(q.name)) throw new Error(`duplicate query ${q.name}`);
      if (!validAccess(q.access, ['system'])) throw new Error(`query ${q.name}: access is a role list or 'system'`);
      checkAppFlags(`query ${q.name}`, q);
      if ((q as { opensBusyWork?: unknown }).opensBusyWork !== undefined) throw new Error(`query ${q.name}: opensBusyWork is for commands (a read-only transaction takes no row lock)`);
      if (q.stepUp !== undefined && typeof q.stepUp !== 'boolean') {
        throw new Error(`query ${q.name}: stepUp must be a boolean when declared`);
      }
      if (q.stepUp === true && !Array.isArray(q.access)) {
        throw new Error(`query ${q.name}: stepUp is declared only on a query with a role list as access`);
      }
      if (q.agent !== undefined && !validAccess(q.agent.roles, ['any'])) throw new Error(`query ${q.name}: agent access names a role list or 'any'`);
      if (q.memberVy !== undefined && q.stream === true) {
        throw new Error(`query ${q.name}: Vy in member mode reads no streamed query (a stream is not a bounded read of the member's own rows)`);
      }
      if (q.memberVy !== undefined && q.sensitive === true) {
        throw new Error(`query ${q.name}: Vy in member mode reads no sensitive query (sensitive reads are user-only and audited before reading)`);
      }
      if (q.memberVy !== undefined && q.stepUp === true) {
        throw new Error(`query ${q.name}: Vy in member mode reads no step-up query (step-up reads require a user with fresh MFA)`);
      }
      if (q.memberVy !== undefined && !Array.isArray(q.access)) {
        throw new Error(`query ${q.name}: Vy in member mode reads only a query with a role list as access (the member's role must be in it)`);
      }
      if (q.memberBriefing !== undefined) {
        if (q.stream === true) {
          throw new Error(`query ${q.name}: member briefing reads no streamed query (a stream is not a bounded read of the member's own rows)`);
        }
        if (q.sensitive === true) {
          throw new Error(`query ${q.name}: member briefing reads no sensitive query (sensitive reads are user-only and audited before reading)`);
        }
        if (q.stepUp === true) {
          throw new Error(`query ${q.name}: member briefing reads no step-up query (step-up reads require a user with fresh MFA)`);
        }
        if (q.extension !== undefined) {
          throw new Error(`query ${q.name}: member briefing cannot combine extension with memberBriefing`);
        }
        if (!Array.isArray(q.access)) {
          throw new Error(`query ${q.name}: member briefing reads only a query with a role list as access (the member's role must be in it)`);
        }
        if (
          q.memberBriefing.reads !== undefined &&
          (!Array.isArray(q.memberBriefing.reads) || q.memberBriefing.reads.some((r) => typeof r !== 'string' || r.length === 0))
        ) {
          throw new Error(`query ${q.name}: memberBriefing.reads lists registered query names`);
        }
      }
      if (q.mcp !== undefined && (!Array.isArray(q.access) || q.stream === true || q.sensitive === true || q.stepUp === true || q.memberVy !== undefined || q.memberBriefing !== undefined || q.extension !== undefined)) {
        throw new Error(`query ${q.name}: an MCP grant reaches only a query with a role list as access that is neither streamed, sensitive, step-up, nor open to member mode, member briefing, or an extension token (ADR-0051 decision 2)`);
      }
      if (q.extension !== undefined && (!Array.isArray(q.access) || q.stream === true || q.stepUp === true)) {
        throw new Error(`query ${q.name}: an extension token reaches only a query with a role list as access, and no streamed or step-up one (ADR-0047 point 10)`);
      }
      if (q.partner !== undefined && (!Array.isArray(q.access) || q.stream === true || q.stepUp === true || q.sensitive === true)) {
        throw new Error(`query ${q.name}: a partner grant reaches only a non-streamed, non-sensitive, non-step-up query with a role list as access (ADR-0070, #11760)`);
      }
      this.#queries.set(q.name, q as QueryDef<unknown, unknown>);
      this.#installedModules.add(moduleOf(q.name));
    }
    return this;
  }

  // A registered command's risk, access, agent approvers and proposal kind (CommandInfo), or null.
  commandInfo(name: string): CommandInfo | null {
    const def = this.#commands.get(name);
    if (!def) return null;
    return {
      name: def.name,
      risk: def.risk,
      access: def.access,
      agentApprovers: [...(def.agentApprovers?.roles ?? [])],
      proposalKind: def.proposalKind ?? def.name,
      contactOrPayment: this.#contactOrPayment.get(def.name) !== false,
      ...(def.mcp ? { mcp: { scope: def.mcp.scope, mode: def.mcp.mode ?? 'run' } } : {}),
    };
  }

  // Whether this runtime registered any command or query of the module (plan Decision 12). The server asks it
  // before registering a module's routes and jobs, so the registry is the one source of what is installed.
  installed(module: string): boolean {
    return this.#installedModules.has(module);
  }

  // The apps this org has: the modules this runtime registered (the deployment's), that the org did not switch off and holds
  // (ADR-0053 section 1), kernel always, sorted. For callers with no context (the worker's sweeps, Vy's tool list, the app's menus); a call
  // inside a command or a query is gated by the call itself. The org's choice comes from ludy_kernel.org_app_on, read without a context.
  async effectiveModules(orgId: string): Promise<string[]> {
    const installed = this.modules();
    const db = await this.#cells.resolveTenant(orgId);
    const { rows } = await sql<{ m: string }>`SELECT m FROM pg_catalog.unnest(${installed}::text[]) AS m WHERE ludy_kernel.org_app_on(${orgId}::uuid, m)`.execute(db);
    const on = new Set(rows.map((r) => r.m));
    const keys = this.#entitlementsPort ? await this.entitlementsOf(orgId, null) : null;
    return installed.filter((m) => m === 'kernel' || (on.has(m) && (keys === null || entitledTo(keys, m))));
  }

  // Whether the app is on for the org (ADR-0053 section 1): the answer of effectiveModules, kept 5 seconds per org so a sweep over many rows of
  // one org asks once. kernel is always on. Errors (the database, not a refusal) are thrown to the caller, which is already per item.
  // `fresh` skips the kept answer: a one-shot job that is dropped when the app is off (it is queued once and nothing sends it again) asks fresh, so an app
  // switched back on a moment ago is never read as still off.
  async appOn(orgId: string, module: string, options: { fresh?: boolean } = {}): Promise<boolean> {
    if (module === 'kernel') return true;
    const key = orgId.toLowerCase();
    const now = Date.now();
    const hit = this.#appsOnCache.get(key);
    if (hit && !options.fresh && now - hit.at < 5_000) return (await hit.modules).has(module);
    const gen = this.#entitlementGenerations.get(key) ?? 0;
    const modules = this.effectiveModules(orgId).then((list) => new Set(list) as ReadonlySet<string>);
    if ((this.#entitlementGenerations.get(key) ?? 0) === gen) {
      this.#appsOnCache.delete(key);
      this.#appsOnCache.set(key, { at: now, modules });
      if (this.#appsOnCache.size > 2_000) {
        const oldest = this.#appsOnCache.keys().next().value;
        if (oldest !== undefined) this.#appsOnCache.delete(oldest);
      }
    }
    try {
      return (await modules).has(module);
    } catch (error) {
      if (this.#appsOnCache.get(key)?.modules === modules) this.#appsOnCache.delete(key);
      throw error;
    }
  }

  // Expires this process's cached billing entitlements and clears derived appOn state for one org (#12738 Slice 1D).
  // Bumps a per-org generation counter so any inflight fetch started before invalidation never writes stale data back.
  // Keeps the last-known keys as an expired entry (at: 0) so the next read always refetches immediately, while an
  // outage right after invalidation still falls back to the last-known restricted modules instead of widening to ['full'].
  invalidateEntitlements(orgId: string): void {
    const key = orgId.toLowerCase();
    const nextGen = (this.#entitlementGenerations.get(key) ?? 0) + 1;
    this.#entitlementGenerations.delete(key);
    this.#entitlementGenerations.set(key, nextGen);
    if (this.#entitlementGenerations.size > ENTITLEMENT_CACHE_MAX) {
      const oldest = this.#entitlementGenerations.keys().next().value;
      if (oldest !== undefined) this.#entitlementGenerations.delete(oldest);
    }
    this.#entitlementInflight.delete(key);
    const existing = this.#entitlementCache.get(key);
    if (existing) {
      this.#entitlementCache.set(key, { keys: existing.keys, at: 0 });
    }
    this.#appsOnCache.delete(key);
  }

  // Whether this runtime registered `module` and the org holds a billing entitlement for it (ADR-0053 section 2).
  // Unlike appOn(), this skips the ludy_kernel.org_app_on SQL query; use only after a SQL definer already enforced
  // tenant status and org_app_on (for example public_page_org).
  async appEntitled(orgId: string, module: string): Promise<boolean> {
    if (module === 'kernel') return true;
    if (!this.installed(module)) return false;
    if (!this.#entitlementsPort) return true;
    return entitledTo(await this.entitlementsOf(orgId, null), module);
  }

  // The org's entitlement keys: cached for a minute, one port call at a time per org, and on a failure of the port (a throw, or no answer in 3
  // seconds) the last answer, `full` when there is none, kept for 10 seconds before the port is asked again, with one log line a minute and one
  // security event a minute (never for an actor that is the system or none: nothing is noted for them). The event is noted outside the call's
  // transaction: noting needs a second connection, and a single-cell deployment shares one pool.
  private entitlementsOf(orgId: string, actor: Actor | null): Promise<readonly string[]> {
    const port = this.#entitlementsPort;
    if (!port) return Promise.resolve(['full']);
    const key = orgId.toLowerCase();
    const now = Date.now();
    const cached = this.#entitlementCache.get(key);
    if (cached && now - cached.at < ENTITLEMENT_TTL_MS) return Promise.resolve(cached.keys);
    const running = this.#entitlementInflight.get(key);
    if (running) return running;
    const gen = this.#entitlementGenerations.get(key) ?? 0;
    const call = this.askEntitlements(orgId, key, gen, port, cached?.keys, now).finally(() => {
      if (this.#entitlementInflight.get(key) === call) this.#entitlementInflight.delete(key);
    });
    this.#entitlementInflight.set(key, call);
    // The note belongs to the call that started the port call, and its actor.
    void call.then((keys) => {
      const failed = this.#entitlementCache.get(key)?.failed === true;
      if (failed && keys && actor && actor.type !== 'system' && Date.now() - this.#entitlementFailureNotedAt > 60_000) {
        this.#entitlementFailureNotedAt = Date.now();
        setImmediate(() => void this.noteSecurityEvent('runtime.entitlements', actor, orgId, 'ENTITLEMENTS_UNAVAILABLE'));
      }
    });
    return call;
  }

  private async askEntitlements(orgId: string, key: string, gen: number, port: (orgId: string) => Promise<readonly string[]>, last: readonly string[] | undefined, now: number): Promise<readonly string[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const remember = (keys: readonly string[], at: number, failed: boolean) => {
      if ((this.#entitlementGenerations.get(key) ?? 0) !== gen) return;
      this.#entitlementCache.delete(key);
      this.#entitlementCache.set(key, { keys, at, failed });
      if (this.#entitlementCache.size > ENTITLEMENT_CACHE_MAX) {
        const oldest = this.#entitlementCache.keys().next().value;
        if (oldest !== undefined) this.#entitlementCache.delete(oldest);
      }
    };
    try {
      const answer = await Promise.race([
        port(orgId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('the entitlements port did not answer')), ENTITLEMENT_TIMEOUT_MS);
        }),
      ]);
      if (!Array.isArray(answer) || !answer.every((k) => typeof k === 'string')) throw new Error('the entitlements port answered something other than a list of keys');
      const keys: readonly string[] = Object.freeze([...answer]);
      remember(keys, now, false);
      return keys;
    } catch (error) {
      if (now - this.#entitlementFailureLoggedAt > 60_000) {
        this.#entitlementFailureLoggedAt = now;
        // The error's name only: a port's message can carry anything its service said (an address, a token), and a log line is no place for it.
        console.error('[runtime] ENTITLEMENTS_UNAVAILABLE', { orgId, reason: error instanceof Error ? error.name.slice(0, 40) : 'unknown', haveLastAnswer: last !== undefined });
      }
      const fallback = last ?? ['full'];
      // The fallback counts as fresh for only the retry interval.
      remember(fallback, now - ENTITLEMENT_TTL_MS + ENTITLEMENT_RETRY_MS, true);
      return fallback;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Whether ludy_kernel.tenant has the apps_off column (slice a's migration). Once seen it stays true for the process.
  private async hasAppsOffColumn(trx: Transaction<Database>): Promise<boolean> {
    if (this.#appsOffColumn) return true;
    const { rows } = await sql<{ present: boolean }>`
      SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'ludy_kernel.tenant'::pg_catalog.regclass AND a.attname = 'apps_off' AND NOT a.attisdropped) AS present`.execute(trx);
    this.#appsOffColumn = rows[0]?.present === true;
    return this.#appsOffColumn;
  }

  // The apps the org switched off, read in the caller's transaction and context (no cache: the owner's choice takes effect at once). With
  // `lock` the row is read FOR SHARE, held to commit (CommandDef.opensBusyWork; never in a read-only transaction).
  private appsOffOf(trx: Transaction<Database>, orgId: string, entered: object, lock: boolean): Promise<ReadonlySet<string>> {
    const known = lock ? undefined : this.#appsOffMemo.get(entered);
    if (known) return known;
    const read = (async () => {
      // A database before the migration that adds the column (an upgrade in progress, or a test of one) has no choice to read: nothing is off. A
      // row the context cannot read, on a database that has the column, is another matter and fails closed below.
      if (!(await this.hasAppsOffColumn(trx))) return new Set<string>() as ReadonlySet<string>;
      let query = trx.selectFrom('ludy_kernel.tenant').select('apps_off').where('org_id', '=', orgId);
      if (lock) query = query.forShare();
      const row = await query.executeTakeFirst();
      // A row the context cannot read is no row: fail closed, never read it as 'no app is off'.
      if (!row) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      return new Set(row.apps_off) as ReadonlySet<string>;
    })();
    this.#appsOffMemo.set(entered, read);
    return read;
  }

  // Whether the call's app is off for the org (ADR-0053): the org switched it off, or does not hold it. kernel, and a definition that
  // declares runsWhenOff, are never off. Called after the session and the membership are checked, so a stranger learns nothing.
  private async appIsOff(
    trx: Transaction<Database>,
    orgId: string,
    entered: object,
    actor: Actor,
    def: { name: string; runsWhenOff?: string; opensBusyWork?: true },
  ): Promise<boolean> {
    const module = moduleOf(def.name);
    if (module === 'kernel' || def.runsWhenOff !== undefined) return false;
    if ((await this.appsOffOf(trx, orgId, entered, def.opensBusyWork === true)).has(module)) return true;
    return this.#entitlementsPort !== null && !entitledTo(await this.entitlementsOf(orgId, actor), module);
  }

  private async refuseIfAppOff(
    trx: Transaction<Database>,
    orgId: string,
    entered: object,
    actor: Actor,
    def: { name: string; runsWhenOff?: string; opensBusyWork?: true },
  ): Promise<void> {
    if (!(await this.appIsOff(trx, orgId, entered, actor, def))) return;
    const module = moduleOf(def.name);
    throw new DomainError('MODULE_OFF', 404, `Ứng dụng ${module} đã được tắt cho công ty này`, { module });
  }

  // The installed modules, sorted.
  modules(): string[] {
    return [...this.#installedModules].sort();
  }

  // A query context for a handler: the transaction, the entered org and role (or agent grant), ctx.query for lookups
  // and the reviser registry.
  // `canOpen`: ctx.open and ctx.openMany work only in a sensitive query, whose read is audited before it starts; in a command, in a nested ctx.query and in
  // any other query they refuse, so a sealed value never reaches an answer or an audit detail without that audit.
  private queryContext(
    trx: Transaction<Database>,
    orgId: string,
    actor: Actor,
    entered: Entered,
    canOpen = false,
    allowedBriefingReads?: ReadonlySet<string>,
  ): QueryContext {
    return {
      trx,
      orgId,
      actor,
      role: entered.role,
      agent: entered.agent,
      memberVy: entered.memberVy,
      memberBriefing: entered.memberBriefing ?? null,
      query: (name, input) => this.lookup(trx, orgId, actor, entered, name, input, allowedBriefingReads),
      reviserOf: (command) => this.reviserOf(command),
      installed: (module) => this.installed(module),
      appEnabled: async (module) =>
        (module === 'kernel' || this.installed(module)) &&
        !(await this.appIsOff(trx, orgId, entered, actor, { name: `${module}._app_check` })),
      command: (name) => this.commandInfo(name),
      open: async (sealed, place, ref) => (await this.openSealed(trx, orgId, actor, [{ sealed, place, ref }], canOpen))[0] as string | ErasedValue,
      openMany: (items) => this.openSealed(trx, orgId, actor, items, canOpen),
    };
  }

  // ctx.query: another query in the caller's transaction and context, checked as Runtime.query() checks it.
  private async lookup<O>(
    trx: Transaction<Database>,
    orgId: string,
    actor: Actor,
    entered: Entered,
    name: string,
    rawInput: unknown,
    allowedBriefingReads?: ReadonlySet<string>,
  ): Promise<Lookup<O>> {
    const def = this.#queries.get(name);
    guardBot(actor, undefined);
    if (!def) {
      const module = moduleOf(name);
      const absent = this.#absentModules ? this.#absentModules.has(module) : true;
      if (absent && !this.#installedModules.has(module)) return { status: 'not_installed', module };
      throw new DomainError('QUERY_NOT_FOUND', 404, `Không có truy vấn ${name}`);
    }
    // An app the org switched off answers the same typed not_installed as one the deployment leaves out.
    if (await this.appIsOff(trx, orgId, entered, actor, def)) return { status: 'not_installed', module: moduleOf(name) };
    const input = parseInput(def.input, rawInput);
    if (entered.memberBriefing && (allowedBriefingReads === undefined || !allowedBriefingReads.has(def.name))) {
      throw new DomainError('FORBIDDEN', 403, 'Vy không được xem nội dung này', { rule: 'member_briefing_access' });
    }
    this.authorizeQuery(def, actor, entered);
    refuseStreamed(def);
    refuseSensitiveLookup(def);
    this.requireQueryStepUp(def, actor);
    const nestedBriefingReads = entered.memberBriefing ? new Set<string>(def.memberBriefing?.reads ?? []) : undefined;
    const value = (await def.handler(this.queryContext(trx, orgId, actor, entered, false, nestedBriefingReads), input)) as O;
    return { status: 'ok', value };
  }

  private authorizeQuery(def: QueryDef<unknown, unknown>, actor: Actor, entered: Entered): void {
    guardBot(actor, undefined);
    authorizeExtension(def.extension, actor);
    authorizePartner(def.partner, actor);
    authorizeMcp(def.mcp, actor);
    const { role, agent, memberVy, memberBriefing } = entered;
    if (memberBriefing) {
      if (
        def.access === 'system' ||
        !def.memberBriefing ||
        def.sensitive === true ||
        def.stream === true ||
        !def.access.includes(memberBriefing.role)
      ) {
        throw new DomainError('FORBIDDEN', 403, 'Vy không được xem nội dung này', { rule: 'member_briefing_access' });
      }
      return;
    }
    if (actor.type === 'agent' && actor.memberVy === true) {
      // Vy in member mode reads only what a query declares for it, and only what the member's own base role may read (ADR-0049 decision 1).
      if (!memberVy || def.access === 'system' || !def.memberVy || !def.access.includes(memberVy.role)) {
        throw new DomainError('FORBIDDEN', 403, 'Vy không được xem nội dung này', { rule: 'member_vy_access' });
      }
      return;
    }
    if (actor.type === 'agent') {
      // Agents read only what a query declares for their role key (ADR-0029); never a system query.
      const roles = def.agent?.roles;
      if (!agent || def.access === 'system' || !roles || (roles !== 'any' && !roles.includes(agent.roleKey))) {
        throw new DomainError('FORBIDDEN', 403, 'Tác tử AI không được xem nội dung này', { rule: 'agent_access' });
      }
      return;
    }
    if (def.access === 'system') {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Không có quyền thực hiện');
    } else if (actor.type === 'user' && (!role || !def.access.includes(role))) {
      throw new DomainError('FORBIDDEN', 403, 'Không có quyền xem');
    }
  }

  // Startup check of the whole registry (createKernel calls it after registering every enabled module), so a mistake
  // fails the boot instead of leaving a reviser that can never run: each reviser revises a registered command that
  // runs through a proposal (access 'proposal'), no proposal command has two revisers, and revisers have an editor.
  // `absentModules` names the modules the deployment ships but leaves out (CROVE_MODULES, ADR-0031): a reviser of a
  // command in one of them never runs, as no proposal of that module is raised, so it is not a mistake. Any other
  // missing command is (a typo, also in the module part of the name). register() cannot check these, because a
  // module may register before the commands it refers to.
  validate(options: { absentModules?: readonly string[] } = {}): this {
    const absent = new Set(options.absentModules ?? []);
    const problems: string[] = [];
    for (const c of this.#commands.values()) {
      if (c.access !== 'proposal_revision') continue;
      const revises = c.revises ?? '';
      const revised = this.#commands.get(revises);
      if (!revised) {
        if (!absent.has(moduleOf(revises))) problems.push(`reviser ${c.name} revises ${revises}, which is not a registered command`);
      } else if (revised.access !== 'proposal') {
        problems.push(`reviser ${c.name} revises ${revises}, which does not run through a proposal (access 'proposal')`);
      }
    }
    for (const [command, names] of this.#revisers) {
      if (names.length > 1) problems.push(`proposal command ${command} has more than one reviser: ${names.join(', ')}`);
    }
    // A command a grant reaches in mode 'proposal' needs the proposer the runtime runs in its place (kernel.mcp.propose).
    for (const c of this.#commands.values()) {
      if ((c.mcp?.mode === 'proposal' || c.mcp?.mode === 'prepared_proposal') && !this.#commands.has(MCP_PROPOSE_COMMAND)) problems.push(`command ${c.name} is reached by an MCP grant as a proposal, but ${MCP_PROPOSE_COMMAND} is not registered`);
    }
    if (this.#revisers.size > 0 && !this.proposalEditor()) problems.push('revisers are registered but no proposal editor (proposalEditor: true) is');
    if (problems.length > 0) throw new Error(`invalid command registry:\n- ${problems.join('\n- ')}`);
    return this;
  }

  private proposalEditor(): CommandDef<unknown, unknown> | undefined {
    for (const c of this.#commands.values()) if (c.proposalEditor === true) return c;
    return undefined;
  }

  private reviserOf(command: string): string | null {
    const names = this.#revisers.get(command);
    return names?.length === 1 ? (names[0] ?? null) : null;
  }

  // The session status check, in the caller's transaction. Fails closed: a user actor without a session id is
  // refused whenever the runtime checks sessions.
  private async checkSession(trx: Transaction<Database>, actor: Actor, orgId: string | null): Promise<void> {
    if (actor.type === 'user' && actor.mcp) {
      // An MCP grant has no Supabase session. Its standing (not revoked, not expired, the consenting user still an owner or admin of
      // the org, the org active and not stopped, the user enabled, the deployment's AI switch off) is read here, in the request's own
      // transaction and before the context is entered, so a revoke, a lost role or a stop applies at once. It names one org.
      if (orgId === null) throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP chỉ dùng được trong tổ chức đã cấp', { rule: 'mcp_org' });
      // A member-bound grant is checked by its own entry (enterContext), which reads the same standing plus the org's switch in this transaction.
      // The worker's wake entry (mcpEntry 'worker') does the same: the worker login has no mcp_grant_check, and the core the entry calls re-reads the same standing in this transaction.
      if (actor.mcp.kind === 'member' || this.#mcpEntry === 'worker') return;
      await sql`SELECT ludy_kernel.mcp_grant_check(${actor.mcp.grantId}::uuid, ${actor.userId}::uuid, ${orgId}::uuid)`.execute(trx);
      return;
    }
    if (actor.type === 'user' && actor.bot) {
      // A bot has no Supabase session. Its standing (session claimed and unexpired, the capture open, the recorder still a member) is read by the one command it reaches, in the transaction of its write and under the
      // row lock of its session, so a stop or a revoke applies at once. It names one org: org-less work is refused.
      if (orgId === null) throw botRefused();
      return;
    }
    if (actor.type === 'user' && actor.extension) {
      // An extension token has no Supabase session. Its standing (not revoked, not expired, the member still in this
      // org, the org active, the user enabled) is read here, in the request's own transaction and before the context
      // is entered, so a revoke or a removal applies at once. It names one org: org-less work is refused.
      if (orgId === null) throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy chỉ dùng được trong tổ chức đã cấp', { rule: 'extension_org' });
      await sql`SELECT ludy_kernel.extension_token_check(${actor.extension.tokenId}::uuid, ${actor.userId}::uuid, ${orgId}::uuid)`.execute(trx);
      return;
    }
    if (actor.type === 'user' && actor.partner) {
      // An Accounting Partner Connect OAuth grant has no Supabase session (ADR-0070, #11760). Its live standing
      // (non-revoked, unexpired, active tenant, consenting user still active owner/admin) is checked here in this
      // transaction before context entry, bound strictly to the grant's single org_id.
      if (orgId === null || actor.partner.orgId !== orgId) {
        throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối đối tác kế toán chỉ dùng được trong tổ chức đã cấp', { rule: 'partner_org' });
      }
      await sql`SELECT ludy_kernel.partner_grant_check(${actor.partner.grantId}::uuid, ${actor.userId}::uuid, ${orgId}::uuid)`.execute(trx);
      return;
    }
    if (actor.type !== 'user' || !this.#sessions) return;
    const sessionId = actor.sessionId;
    if (!sessionId) throw new DomainError('UNAUTHENTICATED', 401, 'Phiên đăng nhập không hợp lệ');
    await this.#sessions.check(trx, { ...actor, sessionId }, orgId);
  }

  private async enter(trx: Transaction<Database>, actor: Actor, orgId: string, mcpWrite?: McpWriteScope, mcpMode?: 'run' | 'proposal' | 'prepared_proposal', mcpModule?: string): Promise<Entered> {
    await this.checkSession(trx, actor, orgId);
    return this.enterContext(trx, actor, orgId, mcpWrite, mcpMode, mcpModule);
  }

  // The module and coworker switches of an MCP grant's write or proposal entry (#4155). The entry's own gate reads the grant's standing (live, the org not stopped, the deployment's AI switch);
  // this reads the two stops an owner or admin uses for one app or one coworker, as an org-chart agent's entry does: an engaged module switch for the module the command belongs to (for a proposal,
  // the command the proposal is for), and an engaged agent switch naming the grant. executeIn calls it right after the context is entered, so the refusal, KILL_SWITCH_ON (403), is audited as the
  // grant's like any other refused command, with no handler run. The app gate (ADR-0053, MODULE_OFF) follows on the same module.
  private async refuseIfMcpSwitched(trx: Transaction<Database>, orgId: string, actor: Actor, entered: Entered): Promise<void> {
    if (entered.mcpSwitchModule === undefined) return;
    if (actor.type !== 'user' || !actor.mcp) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    await sql`SELECT ludy_kernel.mcp_switch_check(${orgId}::uuid, ${actor.mcp.grantId}::uuid, ${entered.mcpSwitchModule}::text)`.execute(trx);
  }

  // Works on a hot standby too: the re-entry guard's advisory lock and pg_locks read are allowed during recovery
  // (PostgreSQL 17, probed in #105). What a standby refuses is every write (25006, INTERNAL 500): commands, a session
  // check that records a first-seen session, refusal audits. Replica reads are not wired up (plan §3.3).
  // `mcpWrite` is the write scope a command declares (CommandDef.mcp), set only when a command runs: an MCP grant that holds it enters its sealed write context in place of the read-only one.
  private async enterContext(trx: Transaction<Database>, actor: Actor, orgId: string, mcpWrite?: McpWriteScope, mcpMode?: 'run' | 'proposal' | 'prepared_proposal', mcpModule?: string): Promise<Entered> {
    if (actor.type === 'system') {
      await sql`SELECT ludy_kernel.enter_system_context(${orgId}::uuid)`.execute(trx);
      return { role: null, agent: null, memberVy: null };
    }
    if (actor.type === 'agent' && actor.memberVy === true) {
      // Worker only. The database checks the run is live, the member is active now, no kill switch or spent budget covers it, and derives the
      // member's rights; the answer carries them (ADR-0049 decision 1).
      const { rows } = await sql<{ entered: { role: string; member: string; module: string; maxRisk: string; tainted: boolean } }>`
        SELECT ludy_kernel.enter_member_vy_context(${orgId}::uuid, ${actor.agentId}::uuid, ${actor.runId}::uuid) AS entered`.execute(trx);
      const got = rows[0]?.entered;
      const risk = got?.maxRisk;
      const role = got?.role;
      if (!got || (risk !== 'R0' && risk !== 'R1') || (role !== 'owner' && role !== 'admin' && role !== 'member' && role !== 'viewer')) {
        throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      }
      return { role: null, agent: null, memberVy: { agentId: actor.agentId, runId: actor.runId, memberUserId: got.member, role, module: got.module, maxRisk: risk, tainted: got.tainted !== false } };
    }
    if (actor.type === 'agent') {
      // Worker only; the database checks the run is live and derives the rest (ADR-0029 section 2).
      const { rows } = await sql<{ entered: { role: string; position: string; module: string; maxRisk: string; tainted: boolean } }>`
        SELECT ludy_kernel.enter_agent_context(${orgId}::uuid, ${actor.agentId}::uuid, ${actor.runId}::uuid) AS entered`.execute(trx);
      const entered = rows[0]?.entered;
      const maxRisk = entered?.maxRisk;
      if (!entered || (maxRisk !== 'R0' && maxRisk !== 'R1' && maxRisk !== 'R2')) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      return {
        role: null,
        agent: {
          agentId: actor.agentId,
          runId: actor.runId,
          positionId: entered.position,
          roleKey: entered.role,
          module: entered.module,
          maxRisk,
          tainted: entered.tainted !== false,
        },
        memberVy: null,
      };
    }
    if (mcpWrite !== undefined && actor.type === 'user' && actor.mcp && (actor.mcp.kind === 'member' || this.#mcpEntry === 'worker')) {
      // A write scope belongs to a company grant on the API's own entry: a member-bound grant and the worker's wake entry never enter a write context. A company grant without the scope enters its read
      // context below, where authorizeMcp refuses the command after entry, so the refusal is audited as the grant's, as any other refused command is.
      throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP không được thực hiện việc này', { rule: 'mcp_scope' });
    }
    if (actor.mcp?.kind === 'member') {
      // A member-bound MCP grant (ADR-0051 decision 2): the sealed context is the grant's, not the person's (no user in the seal, tainted, R0), and
      // it is entered afresh in every request, so a revoke, a demotion or a switch turned off applies to the next call. Queries only: the transaction
      // is already read-only here (query() sets it first) and no command reaches a grant.
      const { rows } = await sql<{ entered: { role: string; member: string; maxRisk: string; tainted: boolean } }>`
        SELECT ludy_kernel.enter_mcp_member_context(${orgId}::uuid, ${actor.mcp.grantId}::uuid) AS entered`.execute(trx);
      const got = rows[0]?.entered;
      const role = got?.role;
      // The member of the seal is the consenting user the edge named; anything else is a bug or tampering, never answered as a role.
      if (!got || got.member !== actor.userId || got.maxRisk !== 'R0' || got.tainted !== true || (role !== 'owner' && role !== 'admin' && role !== 'member' && role !== 'viewer')) {
        throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      }
      return { role, agent: null, memberVy: null };
    }
    if (actor.mcp && mcpWrite !== undefined && (mcpMode === 'proposal' || mcpMode === 'prepared_proposal') && actor.mcp.scopes.includes(mcpWrite)) {
      // A call to a command of mode 'proposal' (ADR-0051 decision 10, #3858 slice d): the sealed context in which a company grant that holds the scope may insert one pending proposal of an exact shape and nothing else.
      const { rows } = await sql<{ entered: { role: string; grantor: string; maxRisk: string; tainted: boolean } }>`
        SELECT ludy_kernel.enter_mcp_company_proposal_context(${orgId}::uuid, ${actor.mcp.grantId}::uuid, ${mcpWrite}::text) AS entered`.execute(trx);
      const got = rows[0]?.entered;
      const role = got?.role;
      if (!got || got.grantor !== actor.userId || got.maxRisk !== 'R1' || got.tainted !== true || (role !== 'owner' && role !== 'admin')) {
        throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      }
      if (mcpModule === undefined) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      return { role, agent: null, memberVy: null, mcpSwitchModule: mcpModule };
    }
    if (actor.mcp && mcpWrite !== undefined && actor.mcp.scopes.includes(mcpWrite) && MCP_WRITE_CONTEXT_SCOPES.includes(mcpWrite)) {
      // A company MCP grant that holds a write scope runs the command that declares it (ADR-0051 decision 2, #3227): the same sealed shape as the read context (agent-shaped, no user,
      // tainted), at R1 and of its own kind, so the database guard lets it write exactly what that scope names. The grantor named in the seal is the user the edge named, else a bug.
      // Each write scope enters its own context, by name: the draft scope the draft entry, the engage and ads scopes the write entry (which seals the scope it was given and the kind of that scope). A scope
      // with no entry is refused here and never falls back to the draft or the read context; the entry's answer must name the scope it was asked for.
      let entry;
      if (mcpWrite === 'ludy.social.draft') entry = sql`ludy_kernel.enter_mcp_company_draft_context(${orgId}::uuid, ${actor.mcp.grantId}::uuid)`;
      else if (mcpWrite === 'ludy.engage.write' || mcpWrite === 'ludy.ads.draft' || mcpWrite === 'ludy.notes.draft_write') entry = sql`ludy_kernel.enter_mcp_company_write_context(${orgId}::uuid, ${actor.mcp.grantId}::uuid, ${mcpWrite}::text)`;
      else throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP không được thực hiện việc này', { rule: 'mcp_scope' });
      const { rows } = await sql<{ entered: { role: string; grantor: string; maxRisk: string; tainted: boolean; scope?: string } }>`SELECT ${entry} AS entered`.execute(trx);
      const got = rows[0]?.entered;
      const role = got?.role;
      if (!got || got.grantor !== actor.userId || got.maxRisk !== 'R1' || got.tainted !== true || (role !== 'owner' && role !== 'admin') || (mcpWrite !== 'ludy.social.draft' && got.scope !== mcpWrite)) {
        throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      }
      if (mcpModule === undefined) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      return { role, agent: null, memberVy: null, mcpSwitchModule: mcpModule };
    }
    if (actor.mcp) {
      // A company MCP grant (ADR-0051 decision 2, slice 3e): the same sealed shape, with no user in the seal, so a policy bound to a user (a private note, a Vy-catalog table) answers nothing to
      // it whatever the grantor holds. The role is the consenting owner's or admin's, read live in this transaction; the grantor named in the seal is the user the edge named, else a bug.
      const { rows } =
        this.#mcpEntry === 'worker'
          ? await sql<{ entered: { role: string; grantor: string; maxRisk: string; tainted: boolean } }>`
              SELECT ludy_kernel.enter_mcp_wake_company_context(${orgId}::uuid, ${actor.mcp.grantId}::uuid) AS entered`.execute(trx)
          : await sql<{ entered: { role: string; grantor: string; maxRisk: string; tainted: boolean } }>`
              SELECT ludy_kernel.enter_mcp_company_context(${orgId}::uuid, ${actor.mcp.grantId}::uuid) AS entered`.execute(trx);
      const got = rows[0]?.entered;
      const role = got?.role;
      if (!got || got.grantor !== actor.userId || got.maxRisk !== 'R0' || got.tainted !== true || (role !== 'owner' && role !== 'admin')) {
        throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      }
      return { role, agent: null, memberVy: null };
    }
    if (this.#contextTokenKey !== null) {
      // Signed right before it is used, as a bind parameter (never in a statement's text). The session goes in only
      // when checkSession ran on it in this transaction, with the mode it ran in.
      const checked = this.#sessions !== null && actor.sessionId ? actor.sessionId : null;
      const token = mintContextToken(this.#contextTokenKey, {
        userId: actor.userId,
        sessionId: checked,
        orgId,
        aal: actor.aal,
        mfaAt: actor.mfaAt ?? null,
        sessionCheck: checked === null ? null : (this.#sessions?.mode ?? null),
      });
      const { rows } = await sql<{ role: MemberRole }>`SELECT ludy_kernel.enter_user_context(${orgId}::uuid, ${token}::text) AS role`.execute(trx);
      return { role: rows[0]?.role ?? null, agent: null, memberVy: null };
    }
    // No key: the database refuses this to ludy_app (#1822 step 2), so a misconfigured runtime fails closed.
    const { rows } = await sql<{ role: MemberRole }>`SELECT ludy_kernel.enter_context(${actor.userId}::uuid, ${orgId}::uuid) AS role`.execute(trx);
    return { role: rows[0]?.role ?? null, agent: null, memberVy: null };
  }

  // An agent runs a command only when the command declares agent access for its position's role key, the command is
  // below R2 (R2 and R3 by an agent need review, P05 and P06; agent proposals do not exist yet, so they are refused),
  // the risk is within the agent's max_risk (P02), and, for a tainted run at R1 or above, the command only propagates
  // the taint (P03). Never a system or proposal-only command.
  private authorizeAgent(def: { access: Access; risk: Risk; agent?: AgentAccess | undefined }, agent: AgentGrant | null): void {
    const refuse = (rule: string, message = 'Tác tử AI không được thực hiện việc này') => {
      throw new DomainError('FORBIDDEN', 403, message, { rule });
    };
    if (!agent) refuse('agent_context');
    const grant = agent as AgentGrant;
    if (typeof def.access === 'string' || !def.agent) refuse('agent_access');
    const access = def.agent as AgentAccess;
    if (access.roles !== 'any' && !access.roles.includes(grant.roleKey)) refuse('agent_access');
    // R2 and R3 by an agent need review (P05, P06): the agent asks for a proposal instead (kernel.task.propose).
    if (def.risk === 'R3') refuse('P05');
    if (def.risk === 'R2') refuse('P06');
    if (RISK_RANK[def.risk] > RISK_RANK[grant.maxRisk]) refuse('P02');
    if (grant.tainted && RISK_RANK[def.risk] >= 1 && access.taint !== 'propagate') refuse('P03');
  }

  // Answers the legal entities the user was let in for when only an entity-scoped permission admitted them (#1507),
  // else null (their role, or the permission org-wide).
  private async authorize(trx: Transaction<Database>, def: CommandDef<unknown, unknown>, actor: Actor, entered: Entered, viaProposal: boolean, mcpTarget?: CommandDef<unknown, unknown>): Promise<readonly string[] | null> {
    // First of all: a meeting bot reaches only the command that declares it (a nested ctx.run included), and an extension token only through the scope the command declares (ADR-0047 point 10).
    guardBot(actor, def.bot);
    authorizeExtension(def.extension, actor);
    authorizePartner(def.partner, actor);
    // An MCP grant runs a command only when it declares a write scope the grant holds; every other command is closed to it.
    authorizeMcp((mcpTarget ?? def).mcp, actor);
    try {
      this.authorizeRole(def, actor, entered, viaProposal);
      return null;
    } catch (error) {
      // A member whose role is not in access may still hold the command's permission through an org-wide role
      // assignment (issue #1279). Read only after the role check failed, in this transaction, never cached.
      const held = await this.holdsPermission(trx, def, actor, entered);
      if (held === false) throw error;
      return held;
    }
  }

  // false, or where the permission is held: null for the whole org, else the entity ids (#1507, permissionScope
  // 'legal_entity' only; any other command reads ctx_has_permission, the org-wide answer, as before).
  private async holdsPermission(trx: Transaction<Database>, def: CommandDef<unknown, unknown>, actor: Actor, entered: Entered): Promise<false | readonly string[] | null> {
    if (def.permission === undefined || actor.type !== 'user' || entered.role === null || typeof def.access === 'string') return false;
    if (def.permissionScope === 'legal_entity') {
      const { rows } = await sql<{ entities: string[] }>`SELECT ludy_kernel.ctx_permission_entities(${def.permission}::text) AS entities`.execute(trx);
      const entities = rows[0]?.entities ?? [];
      if (entities.length === 0) return false;
      return entities.includes('*') ? null : Object.freeze([...entities]);
    }
    const { rows } = await sql<{ held: boolean }>`SELECT ludy_kernel.ctx_has_permission(${def.permission}::text) AS held`.execute(trx);
    return rows[0]?.held === true ? null : false;
  }

  // Vy in member mode runs a command only when the command declares memberVy, its `access` roles also admit the member's base role (a
  // viewer who was given vy.use runs no command a viewer cannot run), it is below R2 and within the run's max_risk, and a tainted run
  // (every member-mode run is) only runs a command that propagates the taint (P03). Never a system or proposal-only command.
  private authorizeMemberVy(def: { access: Access; risk: Risk; memberVy?: MemberVyAccess | undefined }, grant: MemberVyGrant | null): void {
    const refuse = (rule: string) => {
      throw new DomainError('FORBIDDEN', 403, 'Vy không được thực hiện việc này', { rule });
    };
    if (!grant) refuse('member_vy_context');
    const g = grant as MemberVyGrant;
    if (typeof def.access === 'string' || !def.memberVy) refuse('member_vy_access');
    if (!(def.access as readonly MemberRole[]).includes(g.role)) refuse('member_vy_role');
    if (def.risk === 'R3') refuse('P05');
    if (def.risk === 'R2') refuse('P06');
    if (RISK_RANK[def.risk] > RISK_RANK[g.maxRisk]) refuse('P02');
    if (g.tainted && RISK_RANK[def.risk] >= 1 && def.memberVy?.taint !== 'propagate') refuse('P03');
  }

  private authorizeRole(def: CommandDef<unknown, unknown>, actor: Actor, entered: Entered, viaProposal: boolean): void {
    if (actor.type === 'agent' && actor.memberVy === true) {
      this.authorizeMemberVy(def, entered.memberVy);
      return;
    }
    if (actor.type === 'agent') {
      this.authorizeAgent(def, entered.agent);
      return;
    }
    const { access } = def;
    const role = entered.role;
    // access [] grants no member role; a system actor does not pass it either (agent-only commands).
    if (actor.type === 'system' && Array.isArray(access) && access.length === 0) {
      throw new DomainError('FORBIDDEN', 403, 'Không có quyền thực hiện');
    }
    if (access === 'proposal' || access === 'proposal_revision') {
      if (!viaProposal) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
      return;
    }
    if (access === 'system') {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Không có quyền thực hiện');
      return;
    }
    if (actor.type === 'system') return;
    if (!role || !access.includes(role)) throw new DomainError('FORBIDDEN', 403, 'Vai trò của bạn không được thực hiện việc này');
  }

  // Policy P11: R3 run by a user needs aal2 with a second factor in the last 5 minutes. Checked after the role,
  // so a user who may not run the command at all is told so instead of being sent to an MFA challenge.
  private requireStepUp(def: CommandDef<unknown, unknown>, actor: Actor): void {
    if (def.risk !== 'R3' || actor.type !== 'user' || this.stepUp === 'off') return;
    if (!hasFreshMfa(actor)) {
      throw stepUpRequiredError();
    }
  }

  // QueryDef.stepUp: requires a signed-in person with aal2 and a second factor in the last 5 minutes (policy P11).
  // Checked after membership and role authorization, and before any sensitive-read before_read audit row.
  private requireQueryStepUp(def: QueryDef<unknown, unknown>, actor: Actor, nowMs: number = Date.now()): void {
    if (def.stepUp !== true) return;
    if (actor.type !== 'user' || !hasFreshMfa(actor, nowMs)) {
      throw stepUpRequiredError();
    }
  }

  private shouldNoteQueryRefusal(def: QueryDef<unknown, unknown>, audited: boolean, domain: DomainError): boolean {
    if (def.sensitive && !audited) return false;
    return (audited && domain.code === 'FORBIDDEN') || domain.code === 'STEP_UP_REQUIRED';
  }

  // ADR-0028 section 5: R3 run by a user is confirmed with Supabase Auth at execution time when the per-request
  // check does not read Auth itself (jwt). After the role and step-up checks, so a user who may not run the command
  // or lacks fresh MFA is told so without a call to Auth. No cache. Fails closed: an actor without a bound live
  // check gets 503. It runs inside the request transaction, so an R3 holds one pooled connection for at most the
  // live check's timeout (5 s); R3 is rare and human-initiated.
  private async requireLiveSession(def: CommandDef<unknown, unknown>, actor: Actor): Promise<void> {
    if (def.risk !== 'R3' || actor.type !== 'user' || !this.#sessions?.liveCheckForR3) return;
    if (!actor.confirmLive) {
      throw new DomainError('AUTH_UNAVAILABLE', 503, 'Chưa kiểm tra được phiên đăng nhập với máy chủ xác thực, hãy thử lại sau');
    }
    await actor.confirmLive();
  }

  // The proposal state gate (#88). A command that only runs through a proposal is checked against the proposal row
  // in the database, not against the caller's say-so: 'proposal' needs the proposal in state 'approved' for exactly
  // this command, approved by the calling command (executed_command_id), so no other path (an edit, a bug, a replay)
  // can reach a posting command; 'proposal_revision' needs a pending proposal of the command the reviser revises,
  // and the calling definition must be the proposal editor (#161, #216: its declared proposalEditor, not its name),
  // so no other command, nor a reviser nested in a reviser, runs one. The caller holds the row lock. The row is read
  // in the org in context only: another org's proposal id is refused exactly like an id that does not exist.
  private async requireProposalState(
    trx: Transaction<Database>,
    orgId: string,
    def: CommandDef<unknown, unknown>,
    proposalId: string,
    caller: { def: CommandDef<unknown, unknown>; commandId: string },
  ): Promise<void> {
    const proposal = await trx
      .selectFrom('ludy_kernel.proposal')
      .select(['status', 'command', 'executed_command_id'])
      .where('org_id', '=', orgId)
      .where('id', '=', proposalId)
      .executeTakeFirst();
    const allowed =
      def.access === 'proposal'
        ? proposal?.status === 'approved' && proposal.command === def.name && proposal.executed_command_id === caller.commandId
        : caller.def.proposalEditor === true && proposal?.status === 'pending' && proposal.command === def.revises;
    if (!allowed) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt', { rule: 'proposal_state' });
  }

  private sessionDetail(actor: UserActor): Record<string, unknown> {
    return sessionDetail(actor);
  }

  private async writeAudit(
    trx: Transaction<Database>,
    row: {
      orgId: string;
      actor: Actor;
      command: string;
      commandId: string;
      outcome: 'ok' | 'denied' | 'failed';
      // The canonical input (stableStringify); the row stores its input hash.
      input: string;
      target: { type: string; id: string } | null;
      proposalId: string | null;
      detail?: Record<string, unknown>;
      // The hash to store instead of the command input hash: a sensitive read's (sensitiveReadHash).
      inputHash?: string;
    },
  ): Promise<void> {
    // Only the ok row of the proposal's own command (access 'proposal', which requireProposalState admitted for this
    // proposal) names the proposal in audit_event.proposal_id, which the database checks against that command and an
    // approved state. Every other row written under a proposal (the edit's reviser, a command the execution runs, a
    // refusal) names it in detail.under_proposal, which the runtime alone writes (#1706, option B). The id is the
    // database's own text form, lower case, as the database compares it.
    const proposalId = row.proposalId?.toLowerCase() ?? null;
    const ownsProposal = proposalId !== null && row.outcome === 'ok' && this.#commands.get(row.command)?.access === 'proposal';
    const detail: Record<string, unknown> = { ...(row.detail ?? actorDetail(row.actor)) };
    delete detail.under_proposal;
    if (proposalId !== null && !ownsProposal) detail.under_proposal = proposalId;
    await trx
      .insertInto('ludy_kernel.audit_event')
      .values({
        org_id: row.orgId,
        actor_type: row.actor.type,
        actor_id: row.actor.type === 'user' ? row.actor.userId : row.actor.type === 'agent' ? row.actor.agentId : null,
        command: row.command,
        command_id: row.commandId,
        outcome: row.outcome,
        target_type: row.target?.type ?? null,
        target_id: row.target?.id ?? null,
        input_sha256: row.inputHash ?? this.inputHashOf(row.actor, row.command, row.input),
        proposal_id: ownsProposal ? proposalId : null,
        detail: JSON.stringify(detail),
      })
      .execute();
  }

  // The hash a sensitive read's audit row stores for its input: HMAC-SHA256 under the environment's key over the org, the actor
  // key, the query and the canonical input; 'none' when no key is configured. Never a hash anyone can compute without a secret.
  private sensitiveReadHash(orgId: string, actor: Actor, query: string, canonical: string): string {
    if (this.#readAuditKey === null) return 'none';
    return `h1:${createHmac('sha256', this.#readAuditKey).update(['crove.audit.read.v1', orgId, actorKey(actor), query, canonical].join(' ')).digest('hex')}`;
  }

  // The input hash of a command's audit or idempotency row (RuntimeOptions.inputHash): in 'keyed' mode an expression
  // the row's own statement computes in the database, in the caller's sealed context (so it costs no round trip of
  // its own), else the plain SHA-256.
  private inputHashOf(actor: Actor, command: string, canonical: string): RawBuilder<string> | string {
    if (this.inputHash === 'sha256') return sha256Hex(canonical);
    return sql<string>`ludy_kernel.command_input_hash(${actorKey(actor)}, ${command}, ${canonical})`;
  }

  private async runInTx<O>(
    trx: Transaction<Database>,
    def: CommandDef<unknown, unknown>,
    input: unknown,
    // cleanRoot: the proposal command, declared free of contact and payment writes, this command runs under (as
    // itself or nested at any depth below it), if any (P04, #1697).
    // writeScope: the declared-writes check of the nearest caller that declares its writes (#1710), if any.
    // writeCounters: in a caller's scope, the counters this command's handler statements add to.
    base: {
      orgId: string;
      actor: Actor;
      entered: Entered;
      proposalId: string | null;
      parentCommand?: string;
      cleanRoot?: string;
      writeScope?: WriteScope;
      writeCounters?: readonly { n: number }[];
      // The entities an entity-scoped permission let the user in for (#1507); null: no such limit. Required, so every
      // path that runs a command passes what its gate answered.
      permissionEntities: readonly string[] | null;
      // The sealed values of the commands this one runs under (#2666), which its own input must not carry.
      sealed?: ReadonlySet<string>;
      // Read-only `mcp_company` query results prefetched before entering the write transaction (`CommandDef.mcpPrefetch`).
      prefetched?: ReadonlyMap<string, PrefetchedEntry>;
      // Target command when `kernel.mcp.propose` runs on behalf of a `mode: 'proposal' | 'prepared_proposal'` MCP call.
      mcpTarget?: CommandDef<unknown, unknown>;
      // Shared list of outbox event IDs emitted in this transaction across nested ctx.run() calls (#13408).
      emittedEvents?: string[];
    },
  ): Promise<O> {
    const commandId = uuidv7();
    const emittedEvents = base.emittedEvents ?? [];
    const { permissionEntities } = base;
    // The values this command's input seals, and its callers' (SealedInput, #2666): kept out of every record the command writes.
    const sealed = sealedSetOf(input, def.sealedInput, base.sealed);
    // The canonical input of this command's audit row, made before the handler runs (it may change the object it was given).
    const canonicalInput = stableStringify(maskSealed(input, def.sealedInput));
    const refuseSealed = (where: string, value: unknown) => {
      if (leaksSealed(value, sealed)) throw new Error(`command ${def.name}: ${where} carries a sealed input value (sealedInput, #2666)`);
    };
    // Whether the handler named the entity it acts on (ctx.permissionEntity) when an entity holder ran it.
    let entityNamed = false;
    const cleanRoot = base.cleanRoot ?? (def.access === 'proposal' && this.#contactOrPayment.get(def.name) === false ? def.name : undefined);
    let auditDetail: Record<string, unknown> | undefined;
    // Refusals ctx.tryRun caught and rolled back, written after the handler returns.
    const caught: CaughtRefusal[] = [];
    // The nested commands (ctx.run and ctx.tryRun) running now: each one's gate settles before its answer reaches the
    // caller. They run one at a time (a tryRun's savepoint is this transaction's), and the handler may not return
    // while any runs.
    const running = new Set<Promise<void>>();
    const tracked = <T>(start: () => Promise<T>): Promise<T> => {
      let settle = () => {};
      const gate = new Promise<void>((resolve) => {
        settle = resolve;
      });
      running.add(gate);
      return (async () => {
        try {
          return await start();
        } finally {
          running.delete(gate);
          settle();
        }
      })();
    };
    // Waits for every nested command still running; answers whether any was.
    const settleRunning = async (): Promise<boolean> => {
      const any = running.size > 0;
      while (running.size > 0) await Promise.all(running);
      return any;
    };
    // What the handler writes, table by table, against what the command declares (#1710): a command that declares its
    // writes fails when its transaction's row counts (pg_stat_xact_user_tables) show a change in a crove_* table it
    // does not declare, the rows the runtime writes for it (ctx.emit, ctx.activity, ctx.numbering) and those of nested
    // commands that declare their own writes aside. A nested command that declares none counts as this command's. The
    // check is per table: a column left out of a declared table is not seen.
    // A nested command that declares none runs in its caller's scope: its handler's writes count as the caller's, its
    // runtime rows (audit row, events) are set aside there. A write through a definer the handler calls, or by a
    // trigger its statements fire, is counted like the statement itself: the command declares that table too.
    const windows = { open: 0 };
    const writeCheck =
      def.writes === undefined
        ? null
        : { declared: new Set(def.writes.map((w) => w.table)), start: await tableWriteCounts(trx), aside: new Map<string, number>(), unmeasured: false };
    const scope: WriteScope | null =
      writeCheck === null
        ? (base.writeScope ?? null)
        : {
            statements: { n: 0 },
            // Runs work whose writes are not this handler's, and sets them aside. The counts are the whole
            // transaction's, so a statement the handler issues meanwhile (beside a ctx.emit in Promise.all) would be set
            // aside with them: the command then cannot be checked, and fails.
            aside: async <T>(work: () => Promise<T>, rolledBackOnError = false): Promise<T> => {
              const statements = (scope as WriteScope).statements;
              // One window at a time: two open at once would each set aside the other's rows as well.
              if (windows.open > 0) writeCheck.unmeasured = true;
              windows.open += 1;
              // Read before the first await: a statement the handler starts beside this one is counted from here on.
              const issued = statements.n;
              try {
                const before = await tableWriteCounts(trx);
                const setAside = async () => {
                  const after = await tableWriteCounts(trx);
                  if (statements.n !== issued) writeCheck.unmeasured = true;
                  for (const [table, n] of after) writeCheck.aside.set(table, (writeCheck.aside.get(table) ?? 0) + n - (before.get(table) ?? 0));
                };
                let value: T;
                try {
                  value = await work();
                } catch (error) {
                  // A failed tryRun rolled back to its savepoint, so its rows are gone and the counts can still be read.
                  // Any other failure may leave rows that a caller catching the error would keep (a nested command
                  // refused by its own write check after it wrote), so the command can no longer be checked.
                  if (rolledBackOnError) {
                    await setAside().catch(() => {
                      writeCheck.unmeasured = true;
                    });
                  } else {
                    writeCheck.unmeasured = true;
                  }
                  throw error;
                }
                await setAside();
                return value;
              } finally {
                windows.open -= 1;
              }
            },
            undoneIfRolledBack: async <T>(work: (counter: { n: number }) => Promise<T>, rolledBack: (value: T) => boolean): Promise<T> => {
              const statements = (scope as WriteScope).statements;
              // Not a window of its own (the nested command's emits and declared nested commands open theirs inside),
              // but it may not start inside one.
              if (windows.open > 0) writeCheck.unmeasured = true;
              const counter = { n: 0 };
              const issued = statements.n;
              const before = await tableWriteCounts(trx);
              const asideBefore = new Map(writeCheck.aside);
              const setAsideIfUndone = async () => {
                // A window the nested command left open (an emit it did not await) may still write, after the rollback.
                if (windows.open > 0) writeCheck.unmeasured = true;
                const after = await tableWriteCounts(trx);
                // Every statement since the start is the nested command's (its handlers add to both counters).
                if (statements.n - issued !== counter.n) writeCheck.unmeasured = true;
                for (const [table, n] of after) {
                  const setAsideInside = (writeCheck.aside.get(table) ?? 0) - (asideBefore.get(table) ?? 0);
                  writeCheck.aside.set(table, (writeCheck.aside.get(table) ?? 0) + n - (before.get(table) ?? 0) - setAsideInside);
                }
              };
              let value: T;
              try {
                value = await work(counter);
              } catch (error) {
                // tryNested rolled the savepoint back before the error reached here.
                await setAsideIfUndone().catch(() => {
                  writeCheck.unmeasured = true;
                });
                throw error;
              }
              // Committed: its writes stay counted as the caller's, whoever issued them.
              if (rolledBack(value)) await setAsideIfUndone();
              return value;
            },
          };
    const aside = <T>(work: () => Promise<T>, rolledBackOnError = false): Promise<T> => (scope === null ? work() : scope.aside(work, rolledBackOnError));
    // The handler's own statements, counted for the scope through its ctx.trx: on the scope's counter, and in a caller's
    // scope also on the counters of the nested runs this one is part of (base.writeCounters).
    const counters: readonly { n: number }[] = scope === null ? [] : writeCheck !== null ? [scope.statements] : (base.writeCounters ?? [scope.statements]);
    // Transaction control is the runtime's: a handler's raw COMMIT or ROLLBACK, or a savepoint of the runtime's, could
    // end the command's atomicity or keep a refused nested command's writes past its rollback (#1831), whether or not
    // its writes are checked.
    const controlledTrx = trx.withPlugin(refuseTransactionControl(def.name, () => closed));
    const guardedTrx = sealed.size > 0 ? controlledTrx.withPlugin(refuseSealedParams(def.name, sealed)) : controlledTrx;
    const handlerTrx = scope === null ? guardedTrx : guardedTrx.withPlugin(countWrites(counters, () => closed, def.name));
    // Whether the writes of a nested command are its own to declare (it declares writes) or this command's.
    const ownsWrites = (name: string): boolean => this.#commands.get(name)?.writes !== undefined;
    // Set once the handler settled: from then on the runtime writes this command's rows, and nothing the handler
    // left running may write, run a command or roll back to a savepoint in this transaction.
    let closed = false;
    // The rows the runtime is writing for the handler (ctx.emit, ctx.activity, ctx.numbering) right now. The handler may
    // not await them; they still finish before the command does, and before a refused command's savepoint rolls back,
    // so no row of it lands after its rollback (#1831).
    const writing = new Set<Promise<unknown>>();
    const pending = <T>(work: () => Promise<T>): Promise<T> => {
      const promise = work();
      writing.add(promise);
      void promise.then(
        () => writing.delete(promise),
        () => writing.delete(promise),
      );
      // The handler gets a promise of its own, so a failure it neither awaits nor catches is still an unhandled
      // rejection, as before the tracking above handled the original.
      return promise.then((value) => value);
    };
    const settleWriting = async () => {
      while (writing.size > 0) await Promise.allSettled(writing);
    };
    const refuseClosed = (what: string) => {
      if (closed) throw new Error(`command ${def.name}: ${what} after the handler returned`);
    };
    const ctx: CommandContext = {
      // The handler's statements, and those of the queries it runs (ctx.query), go through handlerTrx, so the write
      // check can tell them from the runtime's (#1710).
      ...this.queryContext(handlerTrx, base.orgId, base.actor, base.entered),
      commandId,
      proposalId: base.proposalId,
      parentCommand: base.parentCommand ?? null,
      now: new Date(),
      build: this.build,
      ...(base.prefetched
        ? {
            prefetchedQuery: <Q>(qName: string, qInput: unknown): Lookup<Q> | undefined => {
              refuseClosed('ctx.prefetchedQuery');
              const qDef = this.#queries.get(qName);
              const normalized = qDef ? parseInput(qDef.input, qInput) : qInput;
              const entry = base.prefetched?.get(`${qName}\0${stableStringify(normalized)}`);
              if (!entry) return undefined;
              if (entry.status === 'error') throw entry.error;
              return entry as Lookup<Q>;
            },
          }
        : {}),
      emit: (type, payload) =>
        pending(async () => {
          refuseClosed('ctx.emit');
          if (!type.startsWith(`${def.name.split('.')[0]}.`)) throw new Error(`command ${def.name} cannot emit ${type}`);
          // A proposal command declared free of contact and payment writes, or a command it runs, emits only the events
          // whose handlers were reviewed to write none (P04_CLEAN_EVENTS).
          if (cleanRoot !== undefined && !CLEAN_EVENTS.has(type)) {
            throw new Error(`command ${cleanRoot}: declares no contact or payment write (P04), so it cannot emit ${type}, whose handlers are not reviewed to write none (P04_CLEAN_EVENTS)`);
          }
          // Ids and codes only (#1949): an event outlives every erasure, in the outbox and its archive.
          // Checked as it will be stored: as its JSON (a value's toJSON decides what the database sees).
          const checked = normalizeEventPayload(JSON.parse(JSON.stringify(payload)));
          refuseSealed('ctx.emit', checked);
          const problem = eventPayloadProblem(checked, type);
          if (problem) throw new Error(`command ${def.name} cannot emit ${type} with ${problem}`);
          const { rows } = await aside(() => sql<{ id: string }>`SELECT ludy_kernel.emit(${type}, ${JSON.stringify(checked)}::jsonb, ${commandId}::uuid) AS id`.execute(trx));
          const emittedId = rows[0]?.id ?? '';
          if (emittedId) emittedEvents.push(emittedId);
          return emittedId;
        }),
      emittedEventIds: () => emittedEvents.slice(),
      activity: (recordType, recordId, kind, summary, options) =>
        pending(async () => {
          refuseClosed('ctx.activity');
          refuseSealed('ctx.activity', [recordType, recordId, kind, summary, options?.legalEntityId]);
          await aside(() =>
            trx
              .insertInto('ludy_kernel.activity')
              .values({
                org_id: base.orgId,
                record_type: recordType,
                record_id: recordId,
                kind,
                summary,
                actor_id: base.actor.type === 'user' ? base.actor.userId : null,
                // The database stamps it from the sealed context too (activity_stamp_agent).
                agent_id: base.actor.type === 'agent' ? base.actor.agentId : null,
                ...(options?.legalEntityId === undefined ? {} : { legal_entity_id: options.legalEntityId }),
              })
              .execute(),
          );
        }),
      seal: (ref, place, value) =>
        pending(async () => {
          refuseClosed('ctx.seal');
          // The reference is stored in the clear: a sealed value is never part of it.
          refuseSealed('ctx.seal reference', ref);
          return aside(() => this.sealSubject(trx, base.orgId, base.actor, ref, place, value));
        }),
      resealSubject: (fromRef, toRef, items) =>
        pending(async () => {
          refuseClosed('ctx.resealSubject');
          refuseSealed('ctx.resealSubject fromRef', fromRef);
          refuseSealed('ctx.resealSubject toRef', toRef);
          return aside(() => this.resealSubjectItems(trx, base.orgId, base.actor, fromRef, toRef, items));
        }),
      subjectHash: ((ref: string, purpose: string, value: string, options?: { create?: boolean }) =>
        pending(async () => {
          refuseClosed('ctx.subjectHash');
          // The reference and purpose are checked like ctx.seal: a sealed value never reaches a clear field.
          refuseSealed('ctx.subjectHash reference', ref);
          refuseSealed('ctx.subjectHash purpose', purpose);
          return aside(() => this.hashSubject(trx, base.orgId, base.actor, ref, purpose, value, options?.create !== false));
        })) as CommandContext['subjectHash'],
      keyedHash: (purpose, value, keyId) => {
        refuseClosed('ctx.keyedHash');
        if (this.#keyedHashRoots.length === 0) throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa (CREDENTIAL_KEY)');
        const root = keyId === undefined ? this.#keyedHashRoots[0] : this.#keyedHashRoots.find((r) => r.id === keyId);
        // A key id this deployment no longer keeps is not a missing key: the caller makes the hash again from the value instead of reading the old hash as a change.
        if (!root) throw new DomainError('KEYED_HASH_KEY_RETIRED', 409, 'Khóa mã hóa dùng cho giá trị này đã được thay');
        return keyedHash(root.key, base.orgId, purpose, value);
      },
      keyedHashKeyId: () => {
        refuseClosed('ctx.keyedHashKeyId');
        const root = this.#keyedHashRoots[0];
        if (!root) throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa (CREDENTIAL_KEY)');
        return root.id;
      },
      permissionEntity: (legalEntityId) => {
        refuseClosed('ctx.permissionEntity');
        if (permissionEntities === null) return;
        if (!permissionEntities.includes(legalEntityId)) {
          throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền này với pháp nhân đó', { rule: 'permission_entity' });
        }
        entityNamed = true;
      },
      audit: (detail) => {
        refuseClosed('ctx.audit');
        refuseSealed('ctx.audit', detail);
        // The checked copy, as it will be stored: later changes to the handler's objects change nothing.
        const own = (sealed.size > 0 ? JSON.parse(JSON.stringify(detail)) : { ...detail }) as Record<string, unknown>;
        for (const key of RESERVED_OK_KEYS) delete own[key];
        auditDetail = { ...auditDetail, ...own };
      },
      run: async <R>(name: string, nestedInput: unknown, options?: { proposalId?: string }): Promise<R> => {
        refuseClosed('ctx.run');
        // One nested command at a time: a sibling running beside a tryRun, also one nested inside this run, could have
        // its writes and ok row undone by that tryRun's rollback while it answers success.
        if (running.size > 0) throw new Error(`command ${def.name}: ctx.run runs only while no other nested command runs`);
        const nested = resolveNested(name, nestedInput, options?.proposalId);
        return tracked(() => (ownsWrites(name) ? aside(() => runNested<R>(nested)) : runNested<R>(nested)));
      },
      tryRun: <R>(name: string, nestedInput: unknown, options: TryRunOptions): Promise<TryRunResult<R>> => {
        if (closed) return Promise.reject(new Error(`command ${def.name}: ctx.tryRun after the handler returned`));
        if (running.size > 0) return Promise.reject(new Error(`command ${def.name}: ctx.tryRun runs only while no other nested command runs`));
        if (ownsWrites(name)) return tracked(() => aside(() => tryNested<R>(name, nestedInput, options), true));
        if (scope === null) return tracked(() => tryNested<R>(name, nestedInput, options));
        return tracked(() => scope.undoneIfRolledBack((counter) => tryNested<R>(name, nestedInput, options, counter), (result) => result.status === 'refused'));
      },
      numbering: {
        allocate: (n) =>
          pending(async () => {
            refuseClosed('ctx.numbering.allocate');
            refuseSealed('ctx.numbering.allocate', n);
            const { rows } = await aside(() => sql<{ period_key: string; number: string; allocation_id: string }>`
              SELECT a.period_key, a.number::text AS number, a.allocation_id
              FROM ludy_kernel.allocate_number(${n.legalEntityId}::uuid, ${n.docType}::text, ${n.documentDate}::date, ${n.targetType}::text, ${n.targetId}::uuid) a`.execute(trx));
            const row = rows[0];
            const number = Number(row?.number);
            if (!row || !Number.isSafeInteger(number) || number < 1) throw new Error(`command ${def.name}: allocate_number answered no number`);
            return { periodKey: row.period_key, number, allocationId: row.allocation_id };
          }),
        void: (n) =>
          pending(async () => {
            refuseClosed('ctx.numbering.void');
            refuseSealed('ctx.numbering.void', n.reason);
            const { rows } = await aside(() => sql<{ id: string }>`SELECT ludy_kernel.void_number(${n.allocationId}::uuid, ${n.reason}::text) AS id`.execute(trx));
            const voidId = rows[0]?.id;
            if (!voidId) throw new Error(`command ${def.name}: void_number answered no void`);
            return { voidId };
          }),
      },
    };
    // ctx.run and ctx.tryRun call these only while the handler runs, after both are defined.
    const resolveNested = (name: string, nestedInput: unknown, proposalIdOption: string | undefined): NestedRun => {
      const nested = this.#commands.get(name);
      // A meeting bot's actor runs a nested command only if it declares bot access too, and only for the bot's own meeting.
      guardBot(base.actor, nested?.bot);
      if (!nested || nested.bootstrap) throw new DomainError('COMMAND_NOT_FOUND', 404, `Không có lệnh ${name}`);
      // A one-time secret answer must never flow back into an unflagged caller whose idempotency row or proposal result could persist it (#3428).
      if (nested.noIdempotency && !def.noIdempotency) {
        throw new Error(`command ${def.name}: cannot run ${nested.name} (noIdempotency) unless ${def.name} also declares noIdempotency: true`);
      }
      const parsed = parseInput(nested.input, nestedInput);
      guardBotMeeting(base.actor, nested.bot, parsed);
      // A sealed value passed down: the nested command declares it too (its own path), so its audit row and hash are masked as well.
      if (sealed.size > 0 && leaksSealed(maskSealed(parsed, nested.sealedInput), sealed)) {
        throw new Error(`command ${def.name}: its input of ${name} carries a sealed value of this command that ${name} does not declare in sealedInput`);
      }
      return { def: nested, input: parsed, proposalId: proposalIdOption ?? base.proposalId };
    };
    // counter: for a nested command that declares no writes run in this scope, the counter of this run (undoneIfRolledBack).
    const tryNested = async <R>(name: string, nestedInput: unknown, options: TryRunOptions, counter?: { n: number }): Promise<TryRunResult<R>> => {
      // An unknown command or an input that does not parse is the caller's bug, never a recorded refusal, as for a
      // top-level command (refused before its org is entered, so never audited).
      const nested = resolveNested(name, nestedInput, options.proposalId);
      // The row's input (canonical, hashed when the row is written) and target, from the input as parsed, before the
      // nested handler can change it.
      const canonicalInput = stableStringify(maskSealed(nested.input, nested.def.sealedInput));
      const declared = safeTarget(nested.def, nested.input);
      const target = declared ? Object.freeze({ type: String(declared.type), id: String(declared.id) }) : null;
      // Unique per call, so a tryRun nested in another one never rolls back to the outer savepoint.
      this.#savepointSeq += 1;
      // With a random part: ROLLBACK TO goes to the newest savepoint of that name, so a nested handler that could guess
      // it could set its own, shadow this one, and keep its writes while the caller sees a refusal (#1797).
      const savepoint = sql.raw(`ludy_try_run_${this.#savepointSeq}_${randomUUID().replaceAll('-', '')}`);
      const emittedBefore = emittedEvents.length;
      await sql`SAVEPOINT ${savepoint}`.execute(trx);
      // Undoes the nested command. Every path that does not return its value takes it, so a handler that catches the
      // error and goes on never keeps a refused or failed command's writes, and an aborted transaction is usable again.
      const discard = async () => {
        await sql`ROLLBACK TO SAVEPOINT ${savepoint}`.execute(trx);
        await sql`RELEASE SAVEPOINT ${savepoint}`.execute(trx);
        emittedEvents.length = emittedBefore;
      };
      // Before an error propagates: a failed rollback (the connection may be gone) never replaces the original
      // error, which is what the caller needs; it is logged with ids and codes only.
      const discardQuietly = async (original: unknown) => {
        try {
          await discard();
        } catch (rollbackError) {
          const sqlState = (rollbackError as { code?: unknown } | null)?.code;
          console.error(`[command ${def.name}] TRY_RUN_ROLLBACK_FAILED`, {
            orgId: base.orgId,
            commandId,
            nested: nested.def.name,
            error: original instanceof DomainError ? original.code : 'INTERNAL',
            sqlState: typeof sqlState === 'string' ? sqlState : null,
          });
        }
      };
      let value: R;
      try {
        value = await runNested<R>(nested, counter);
      } catch (error) {
        if (!(error instanceof DomainError)) {
          await discardQuietly(error);
          throw error;
        }
        // The snapshot the row is written from, taken before anyone else sees the refusal again.
        const code = error.code;
        const status = error.status;
        if (!AUDITED_REFUSAL_STATUSES.has(status) || isNeverRecovered(code)) {
          await discardQuietly(error);
          throw error;
        }
        let snapshot: CaughtRefusal;
        let refusal: DomainError;
        try {
          snapshot = Object.freeze({
            command: nested.def.name,
            code,
            security: isSecurityRefusal(error),
            outcome: status === 403 ? 'denied' : 'failed',
            input: canonicalInput,
            target,
            proposalId: nested.proposalId,
            detail: deepFreeze({ ...caughtRefusalDetail(error, base.actor, { command: def.name, nested: nested.def.name, orgId: base.orgId, commandId }), parentCommand: def.name, parentCommandId: commandId }),
          });
          refusal = frozenRefusal(error);
        } catch (snapshotError) {
          // Not expected (the copies above fall back), but never leave the savepoint open or replace the refusal.
          console.error(`[command ${def.name}] TRY_RUN_SNAPSHOT_FAILED`, {
            orgId: base.orgId,
            commandId,
            nested: nested.def.name,
            refusal: code,
            error: snapshotError instanceof Error ? snapshotError.name : 'unknown',
          });
          await discardQuietly(snapshotError);
          throw error;
        }
        let recovered: boolean;
        try {
          recovered = options.recover(refusal) === true;
        } catch (recoverError) {
          await discardQuietly(recoverError);
          throw recoverError;
        }
        if (!recovered) {
          await discardQuietly(error);
          throw error;
        }
        // Recovered: the caller goes on, so a failed rollback fails it here rather than keep the refused writes.
        await discard();
        caught.push(snapshot);
        return { status: 'refused', refusal };
      }
      await sql`RELEASE SAVEPOINT ${savepoint}`.execute(trx);
      return { status: 'ok', value };
    };
    const runNested = async <R>(nested: NestedRun, counter?: { n: number }): Promise<R> => {
      // P04 is derived from a proposal command's declared writes, so one that declares no contact or payment write never
      // runs a command that may write one (or declares nothing), whoever runs it and however deep it is nested.
      if (cleanRoot !== undefined && this.#contactOrPayment.get(nested.def.name) !== false) {
        throw new Error(`command ${cleanRoot}: declares no contact or payment write (P04), so it cannot run ${nested.def.name}, which may write one`);
      }
      // Nor one that declares a job table: what it starts runs under the job's own declaration (#2107).
      const startsJobs = cleanRoot === undefined ? [] : jobTablesOf(nested.def.writes);
      if (startsJobs.length > 0) {
        throw new Error(`command ${cleanRoot}: declares no contact or payment write (P04), so it cannot run ${nested.def.name}, which declares ${startsJobs.join(', ')}: the job it starts runs later under its own declaration (#2107)`);
      }
      const { proposalId } = nested;
      // A nested command, and the command an approved proposal runs, answers to the same gate: MODULE_OFF rolls the caller back.
      await this.refuseIfAppOff(trx, base.orgId, base.entered, base.actor, nested.def);
      const nestedMcpTarget = def.name === MCP_PROPOSE_COMMAND && base.mcpTarget?.mcp?.mode === 'prepared_proposal' ? base.mcpTarget : undefined;
      const permissionEntities = await this.authorize(trx, nested.def, base.actor, base.entered, proposalId !== null, nestedMcpTarget);
      if (proposalId !== null && (nested.def.access === 'proposal' || nested.def.access === 'proposal_revision')) {
        await this.requireProposalState(trx, base.orgId, nested.def, proposalId, { def, commandId });
      }
      this.requireStepUp(nested.def, base.actor);
      // An R3 command already confirmed the session live for this execution.
      if (def.risk !== 'R3') await this.requireLiveSession(nested.def, base.actor);
      const nestedBase = { ...base };
      delete nestedBase.prefetched;
      delete nestedBase.mcpTarget;
      return this.runInTx<R>(trx, nested.def, nested.input, {
        ...nestedBase,
        emittedEvents,
        proposalId,
        parentCommand: def.name,
        // The nested command's own gate, never its caller's.
        permissionEntities,
        ...(sealed.size > 0 ? { sealed } : {}),
        ...(cleanRoot !== undefined ? { cleanRoot } : {}),
        ...(scope !== null ? { writeScope: scope, writeCounters: counter ? [...counters, counter] : counters } : {}),
      });
    };
    let output: O;
    try {
      output = (await def.handler(ctx, input)) as O;
      closed = true;
    } catch (error) {
      closed = true;
      // A nested command or a runtime write the handler left running still uses this transaction's connection: let
      // them settle before the transaction (or a tryRun's savepoint) rolls back.
      await settleWriting();
      await settleRunning();
      throw cleanedError(error, def.name, sealed);
    }

    // Read before waiting: a nested command the handler left running may fail while the runtime's writes settle, and
    // must still fail this command.
    const leftRunning = running.size > 0;
    await settleWriting();
    // Before the runtime writes this command's rows: a nested command still running would share the connection with
    // them, and a tryRun's rollback could undo them, so the command fails instead and commits nothing.
    if ((await settleRunning()) || leftRunning) throw new Error(`command ${def.name}: the handler returned while a nested command was still running`);
    // The answer is stored for a replay (idempotency_key.response) and returned: it carries ids, never a sealed value. Checked as it will be stored, after the
    // nested commands and the runtime's own writes settled (a refusal earlier would roll back a savepoint under a late statement).
    if (sealed.size > 0) {
      const stored = JSON.parse(JSON.stringify(output ?? null)) as unknown;
      refuseSealed('the output', stored);
      // What was checked is what is stored and returned: a getter or a toJSON cannot answer differently the second time.
      output = stored as O;
    }
    // An entity holder's command that never named its entity fails closed (#1507).
    if (permissionEntities !== null && !entityNamed) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền này với pháp nhân đó', { rule: 'permission_entity' });
    }
    if (writeCheck !== null) {
      if (writeCheck.unmeasured) {
        throw new Error(
          `command ${def.name}: its writes cannot be checked (a nested command failed, or the handler wrote while the runtime wrote for it: run ctx.emit, ctx.activity, ctx.numbering and nested commands one at a time) (#1710)`,
        );
      }
      const undeclared = [...(await tableWriteCounts(trx))]
        .filter(([table, n]) => n - (writeCheck.start.get(table) ?? 0) - (writeCheck.aside.get(table) ?? 0) > 0 && !writeCheck.declared.has(table))
        .map(([table]) => table)
        .sort();
      if (undeclared.length > 0) throw new Error(`command ${def.name}: wrote ${undeclared.join(', ')}, which it does not declare (#1710)`);
    }
    // Each refusal row first counts the refusal in its refusal_tally row (actor, command, code), which stays locked
    // until commit. Written only now, after every nested command ran, and in (command, code) order, so two commands of
    // one actor never wait on each other's tally rows while either still waits for a lock its nested commands take.
    const byKey = (a: CaughtRefusal, b: CaughtRefusal) => compareText(a.command, b.command) || compareText(a.code, b.code);
    // In a caller's scope (no declaration of its own), the rows the runtime writes for this command are set aside there.
    const late = writeCheck === null ? aside : <T>(work: () => Promise<T>) => work();
    for (const refusal of [...caught].sort(byKey)) {
      await late(() => this.writeNestedRefusalAudit(trx, base, refusal));
    }
    // R3 rows record the assurance used: aal, session_id and the MFA timestamp (ADR-0028 section 5). The runtime's
    // keys come last, so a command's ctx.audit facts never replace them.
    const assurance = def.risk === 'R3' && base.actor.type === 'user' ? this.sessionDetail(base.actor) : undefined;
    const detail =
      auditDetail || assurance
        ? { ...auditDetail, ...actorDetail(base.actor), ...assurance }
        : undefined;
    await late(() =>
      this.writeAudit(trx, {
        orgId: base.orgId,
        actor: base.actor,
        command: def.name,
        commandId,
        outcome: 'ok',
        input: canonicalInput,
        target: safeTarget(def, input),
        proposalId: base.proposalId,
        ...(detail ? { detail } : {}),
      }),
    );
    return output;
  }

  async execute<O = unknown>(name: string, rawInput: unknown, options: ExecuteOptions): Promise<O> {
    const def = this.#commands.get(name);
    guardBot(options.actor, def?.bot);
    if (!def || def.bootstrap) throw new DomainError('COMMAND_NOT_FOUND', 404, `Không có lệnh ${name}`);
    const orgId = options.orgId;
    if (options.actor.type === 'user' && options.actor.mcp && def.mcp?.mode === 'prepared_proposal') {
      // A server-prepared MCP proposal command (Wave K3, #13208) never accepts the target's raw execution payload from an MCP client:
      // it passes only the preparer input to kernel.mcp.propose, which runs the server-side preparer to lock amounts, planHash, and caps.
      const proposer = this.#commands.get(MCP_PROPOSE_COMMAND);
      if (!proposer) throw new DomainError('COMMAND_NOT_FOUND', 404, `Không có lệnh ${MCP_PROPOSE_COMMAND}`);
      if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
        throw new DomainError('INVALID', 422, 'Nội dung đề xuất không hợp lệ');
      }
      return this.executeIn<O>(
        MCP_PROPOSE_COMMAND,
        proposer,
        { command: name, prepareInput: rawInput as Record<string, unknown> },
        options.actor,
        options.idempotencyKey,
        () => this.#cells.resolveTenant(orgId),
        async () => orgId,
        def,
      );
    }
    const input = parseInput(def.input, rawInput);
    guardBotMeeting(options.actor, def.bot, input);
    if (options.actor.type === 'user' && options.actor.mcp && def.mcp?.mode === 'proposal') {
      // An MCP grant's call to a command of mode 'proposal' never executes it (ADR-0051 decision 10, #3858 slice d): the kernel's proposer runs in its place, in the sealed proposal context of the
      // command's scope, and makes a pending proposal of the command and this (parsed) input. The scope is checked against the command's own declaration, and a refusal is audited under its name.
      const proposer = this.#commands.get(MCP_PROPOSE_COMMAND);
      if (!proposer) throw new DomainError('COMMAND_NOT_FOUND', 404, `Không có lệnh ${MCP_PROPOSE_COMMAND}`);
      // A proposal command takes the envelope the approval runs it with, `{ payload, acceptFailedChecks? }`: the proposal stores the payload, and what the approver accepts (failed checks, a posting date) is the
      // approver's to choose at approval, never a client's: a call that sets either is refused before anything is written.
      const envelope = input as { payload?: unknown; acceptFailedChecks?: unknown; postingDate?: unknown };
      if (typeof envelope.payload !== 'object' || envelope.payload === null || Array.isArray(envelope.payload) || envelope.acceptFailedChecks === true || envelope.postingDate !== undefined) {
        throw new DomainError('INVALID', 422, 'Nội dung đề xuất không hợp lệ');
      }
      return this.executeIn<O>(MCP_PROPOSE_COMMAND, proposer, { command: name, payload: envelope.payload }, options.actor, options.idempotencyKey, () => this.#cells.resolveTenant(orgId), async () => orgId, def);
    }
    return this.executeIn<O>(name, def, input, options.actor, options.idempotencyKey, () => this.#cells.resolveTenant(orgId), async () => orgId, undefined, orgId);
  }

  // Runs an org-less command (see CommandDef.bootstrap). Only users run them; the org comes from the definer.
  async executeOrgless<O = unknown>(name: string, rawInput: unknown, options: ExecuteOrglessOptions): Promise<O> {
    const def = this.#commands.get(name);
    const bootstrap = def?.bootstrap;
    guardBot(options.actor, undefined);
    if (!def || !bootstrap) throw new DomainError('COMMAND_NOT_FOUND', 404, `Không có lệnh ${name}`);
    if (options.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Không có quyền thực hiện');
    const input = parseInput(def.input, rawInput);
    // The session is checked before the definer runs (no org yet), and again for the org when it is entered. There
    // is no org to resolve a cell from, so the transaction opens on the control plane and the new org lives in
    // the control plane's cell (plan §3.6).
    const controlPlane = async () => this.#cells.controlPlane();
    return this.executeIn<O>(name, def, input, options.actor, options.idempotencyKey, controlPlane, async (trx) => {
      await this.checkSession(trx, options.actor, null);
      return bootstrap(trx, options.actor, input, options.idempotencyKey ?? null, { sessionMode: this.sessionMode });
    });
  }

  private async prefetchMcpQueries(
    db: Db,
    def: CommandDef<unknown, unknown>,
    input: unknown,
    actor: Actor,
    orgId: string,
  ): Promise<ReadonlyMap<string, PrefetchedEntry> | undefined> {
    if (
      def.mcpPrefetch === undefined ||
      def.mcp === undefined ||
      (def.mcp.mode ?? 'run') !== 'run' ||
      actor.type !== 'user' ||
      actor.mcp === undefined ||
      actor.mcp.kind === 'member' ||
      this.#mcpEntry === 'worker' ||
      !actor.mcp.scopes.includes(def.mcp.scope) ||
      !UUID_RE.test(orgId)
    ) {
      return undefined;
    }
    const specs = def.mcpPrefetch(input);
    if (specs.length === 0) return undefined;
    try {
      return await db.transaction().execute(async (readTrx) => {
        await this.checkSession(readTrx, actor, orgId);
        await sql`SET TRANSACTION READ ONLY`.execute(readTrx);
        const readEntered = await this.enterContext(readTrx, actor, orgId);
        await this.refuseIfMcpSwitched(readTrx, orgId, actor, { ...readEntered, mcpSwitchModule: moduleOf(def.name) });
        await this.refuseIfAppOff(readTrx, orgId, readEntered, actor, def);

        const results = new Map<string, PrefetchedEntry>();
        for (const spec of specs) {
          const qDef = this.#queries.get(spec.query);
          let key = `${spec.query}\0${stableStringify(spec.input)}`;
          if (!qDef) {
            if (results.has(key)) continue;
            const mod = moduleOf(spec.query);
            const absent = this.#absentModules ? this.#absentModules.has(mod) : true;
            results.set(
              key,
              absent && !this.#installedModules.has(mod)
                ? { status: 'not_installed', module: mod }
                : { status: 'error', error: new DomainError('QUERY_NOT_FOUND', 404, `Không có truy vấn ${spec.query}`) },
            );
            continue;
          }
          try {
            const qInput = parseInput(qDef.input, spec.input);
            key = `${spec.query}\0${stableStringify(qInput)}`;
            if (results.has(key)) continue;
            if (qDef.sensitive) {
              throw new DomainError('FORBIDDEN', 403, 'Truy vấn nhạy cảm không được đọc trước', { rule: 'sensitive_only' });
            }
            refuseStreamed(qDef);
            if (await this.appIsOff(readTrx, orgId, readEntered, actor, qDef)) {
              results.set(key, { status: 'not_installed', module: moduleOf(spec.query) });
              continue;
            }
            this.authorizeQuery(qDef, actor, readEntered);
            this.requireQueryStepUp(qDef, actor);
            await sql`SAVEPOINT ludy_mcp_prefetch`.execute(readTrx);
            try {
              const value = await qDef.handler(
                this.queryContext(readTrx.withPlugin(refuseTransactionControl(spec.query)), orgId, actor, readEntered, false),
                qInput,
              );
              await sql`RELEASE SAVEPOINT ludy_mcp_prefetch`.execute(readTrx);
              results.set(key, { status: 'ok', value });
            } catch (qErr) {
              await sql`ROLLBACK TO SAVEPOINT ludy_mcp_prefetch`.execute(readTrx).catch(() => undefined);
              throw qErr;
            }
          } catch (qErr) {
            const dom = toDomainError(qErr);
            if (dom.code === 'MODULE_OFF') {
              results.set(key, { status: 'not_installed', module: moduleOf(spec.query) });
            } else {
              results.set(key, { status: 'error', error: dom });
            }
          }
        }
        return results;
      });
    } catch (gateErr) {
      const dom = toDomainError(gateErr);
      if (dom.code === 'MODULE_OFF' || dom.code === 'KILL_SWITCH_ON' || dom.status === 403) {
        return undefined;
      }
      throw gateErr;
    }
  }

  private async executeIn<O>(
    name: string,
    def: CommandDef<unknown, unknown>,
    input: unknown,
    actor: Actor,
    idempotencyKey: string | undefined,
    cell: () => Promise<Db>,
    resolveOrg: (trx: Transaction<Database>) => Promise<string>,
    // The command an MCP call to a proposal-mode command is for: `def` is then the proposer, and the scope, the mode and the audit name are the target's.
    mcpTarget?: CommandDef<unknown, unknown>,
    prefetchOrgId?: string,
  ): Promise<O> {
    const canonical = stableStringify(maskSealed(input, def.sealedInput));
    let orgId = '';
    let context: Entered = { role: null, agent: null, memberVy: null };
    let entered = false;
    // An org-less command's org was created by this transaction (not a replay into an org that already existed):
    // the tenant row's xmin is this transaction's id (the definer inserts it outside any subtransaction).
    let orgIsNew = false;
    try {
      const db = await cell();
      if (prefetchOrgId) orgId = prefetchOrgId;
      const prefetched = mcpTarget || !prefetchOrgId ? undefined : await this.prefetchMcpQueries(db, def, input, actor, prefetchOrgId);
      return await db.transaction().execute(async (trx) => {
        orgId = await resolveOrg(trx);
        context = await this.enter(trx, actor, orgId, (mcpTarget ?? def).mcp?.scope, (mcpTarget ?? def).mcp?.mode, moduleOf((mcpTarget ?? def).name));
        entered = true;
        await this.refuseIfMcpSwitched(trx, orgId, actor, context);
        if (def.bootstrap) {
          const { rows } = await sql<{ fresh: boolean }>`
            SELECT COALESCE(t.xmin = pg_catalog.pg_current_xact_id_if_assigned()::xid, false) AS fresh
            FROM ludy_kernel.tenant t WHERE t.org_id = ${orgId}::uuid`.execute(trx);
          orgIsNew = rows[0]?.fresh === true;
        }
        // The per-org app gate (ADR-0053), after the session and the membership and before the role check, the idempotency key and the handler.
        // A proposal an MCP grant makes for a command of an app the org switched off is refused as the command itself would be (the gate reads the target's module, not the proposer's).
        if (!def.bootstrap) await this.refuseIfAppOff(trx, orgId, context, actor, mcpTarget ?? def);
        const permissionEntities = await this.authorize(trx, def, actor, context, false, mcpTarget);
        this.requireStepUp(def, actor);
        await this.requireLiveSession(def, actor);

        if (idempotencyKey !== undefined && def.noIdempotency) {
          throw new DomainError('IDEMPOTENCY_UNSUPPORTED', 400, 'Lệnh này trả về mã bí mật dùng một lần nên không hỗ trợ khóa chống lặp');
        }
        if (idempotencyKey) {
          const key = actorKey(actor);
          const requestHash = this.inputHashOf(actor, name, canonical);
          const claimed = await trx
            .insertInto('ludy_kernel.idempotency_key')
            .values({ org_id: orgId, actor_key: key, key: idempotencyKey, command: name, request_sha256: requestHash, response: null })
            .onConflict((oc) => oc.doNothing())
            .returning('key')
            .executeTakeFirst();
          if (!claimed) {
            // The stored hash is compared with this runtime's hash of the input only. A row claimed before the switch
            // to keyed hashes (#1732) holds the plain SHA-256, matches no keyed hash, and is refused as another request,
            // so a retry against it never runs the command again; the 7-day retention removes such rows (#1750).
            const existing = await trx
              .selectFrom('ludy_kernel.idempotency_key')
              .select(['command', 'response', sql<boolean>`(request_sha256 = ${requestHash})`.as('same_request')])
              .where('org_id', '=', orgId)
              .where('actor_key', '=', key)
              .where('key', '=', idempotencyKey)
              .executeTakeFirst();
            if (!existing || existing.command !== name || existing.same_request !== true) {
              throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
            }
            const stored = existing.response as { value?: O } | null;
            if (stored !== null && typeof stored === 'object' && 'value' in stored) return stored.value as O;
            throw new DomainError('RETRY', 409, 'Yêu cầu đang được xử lý');
          }
          const output = await this.runInTx<O>(trx, def, input, { orgId, actor, entered: context, proposalId: null, permissionEntities, ...(prefetched ? { prefetched } : {}), ...(mcpTarget ? { mcpTarget } : {}) });
          await trx
            .updateTable('ludy_kernel.idempotency_key')
            .set({ response: JSON.stringify({ value: output ?? null }) })
            .where('org_id', '=', orgId)
            .where('actor_key', '=', key)
            .where('key', '=', idempotencyKey)
            .execute();
          return output;
        }
        return this.runInTx<O>(trx, def, input, { orgId, actor, entered: context, proposalId: null, permissionEntities, ...(prefetched ? { prefetched } : {}), ...(mcpTarget ? { mcpTarget } : {}) });
      });
    } catch (error) {
      const domain = toDomainError(error);
      // An org-less command that failed after creating its org rolled the org back, so there is no org to audit
      // the refusal in; a refused replay into an org that already existed is audited there. A 404 after the
      // membership was established (plan §4.4 steps 7 and 14: a record the actor named is not in the org, such as
      // MEMBER_NOT_FOUND for a member of another org) is audited as failed like 409 and 422. Other statuses are not
      // audited today.
      // A line's wake event for a grant that does not hold the line's scope (MCP_WAKE_SCOPE, #3858 slice e) is the same: the sweep offers a line's source to every due grant and the database says which are not for it.
      // A refusal because the app is off is the org's state, not an attempt to audit, and the worker, a sweep and the relay meet it every
      // tick for every item of an off org: it writes no row and spends none of the refusal budget when the system is the actor. A person's
      // or an AI agent's call keeps its failed row.
      if (entered && !orgIsNew && AUDITED_REFUSAL_STATUSES.has(domain.status) && !((domain.code === 'MODULE_OFF' || domain.code === 'MCP_WAKE_SCOPE') && actor.type === 'system')) {
        // The refusal of an MCP call to a proposal command is audited under the target's name with NO target: the target's id would come from the client's payload.
        const refusalInput = mcpTarget
          ? mcpTarget.mcp?.mode === 'prepared_proposal'
            ? { prepareInput: (input as { prepareInput?: unknown }).prepareInput }
            : { payload: (input as { payload?: unknown }).payload }
          : input;
        await this.writeRefusalAudit((mcpTarget ?? def).name, mcpTarget ? withoutTarget(mcpTarget) : def, refusalInput, canonical, actor, orgId, domain);
      } else if (!entered || orgIsNew) {
        if (isPreMembershipRefusal(domain)) {
          // Refused before the caller was a member of the org (or the org-less command's new org rolled back with
          // it): there is no org to audit in, so it is noted in security_event (plan §4.4 step 3, issue #1006).
          await this.noteSecurityEvent(name, actor, orgIsNew ? null : orgId || null, specificRefusal(domain));
        }
        if (!entered && !orgIsNew && actor.type === 'user' && actor.mcp && orgId) {
          await this.writeMcpEntryRefusalAudit((mcpTarget ?? def).name, actor, orgId, domain);
        }
      }
      if (domain.code === 'INTERNAL') logInternal(`execute ${name}`, error, { orgId, actor });
      throw domain;
    }
  }

  // Writes the denied/failed audit row of a refused command in a new short transaction (plan §4.4 step 14,
  // §4.10). The command already rolled back, so a lost refusal row hides no change; the caller still gets the
  // original refusal, never a 500 that would mask it. The loss is never silent: it is logged with ids and
  // codes only (no input, no row content, no driver message, which can quote values). The refusal is counted first
  // (issue #162): past the per-actor or per-org bound it is only counted, and no row is written.
  private async writeRefusalAudit(
    name: string,
    def: CommandDef<unknown, unknown>,
    input: unknown,
    canonical: string,
    actor: Actor,
    orgId: string,
    refusal: DomainError,
  ): Promise<void> {
    const commandId = uuidv7();
    const outcome = refusal.status === 403 ? 'denied' : 'failed';
    const memberDenied = outcome === 'denied' && actor.type === 'agent' && actor.memberVy === true;
    try {
      const db = await this.#cells.resolveTenant(orgId);
      await db.transaction().execute(async (trx) => {
        await this.enter(trx, actor, orgId);
        if (!(await this.countRefusal(trx, name, { code: refusal.code, security: isSecurityRefusal(refusal) }, actor, orgId))) return;
        await this.writeAudit(trx, {
          orgId,
          actor,
          command: name,
          commandId,
          outcome,
          input: canonical,
          // The model's input names the target of a refused command: a member-mode denied row carries none (the guard refuses one).
          target: memberDenied ? null : safeTarget(def, input),
          proposalId: null,
          detail: refusalAuditDetail(refusal, actor),
        });
      });
    } catch (auditError) {
      // Every loss is logged, including an actor removed from the org between the command and this write
      // (NOT_A_MEMBER from enter()): the row goes into the org's audit only through the actor's own context.
      const lost = toDomainError(auditError);
      const sqlState = auditError instanceof DomainError ? null : (auditError as { code?: unknown } | null)?.code;
      console.error(`[execute ${name}] AUDIT_WRITE_FAILED`, {
        orgId,
        commandId,
        actorType: actor.type,
        actorId: actorId(actor),
        outcome,
        refusal: refusal.code,
        error: lost.code,
        sqlState: typeof sqlState === 'string' ? sqlState : null,
      });
      if (contextTaint(auditError)) logInternal(`execute ${name} refusal audit`, auditError, { orgId, actor });
      // An actor removed from the org in between: the org's audit no longer takes the row, security_event does.
      if (lost.code === 'NOT_A_MEMBER' && !memberDenied) await this.noteSecurityEvent(name, actor, orgId, refusal.code);
    }
    // Vy in member mode reaching for a command it may not run is worth a note whether or not its row fit the guard's bound (security_event samples per caller).
    if (memberDenied) await this.noteSecurityEvent(name, actor, orgId, refusal.code);
  }

  // Notes a refusal made before membership was established in ludy_kernel.security_event (sampled per caller,
  // kept 30 days), in its own statement with no tenant context. Best effort, like the refusal audit: a failure is
  // logged with ids and codes only and never replaces the caller's refusal. System actors are not noted: they are the
  // deployment's own jobs, never an outside caller.
  private async noteSecurityEvent(name: string, actor: Actor, orgId: string | null, code: string): Promise<void> {
    if (actor.type === 'system') return;
    const caller = actor.type === 'user' ? `user:${actor.userId.toLowerCase()}` : `agent:${actor.agentId.toLowerCase()}`;
    const target = orgId && UUID_RE.test(orgId) ? orgId.toLowerCase() : null;
    try {
      await sql`SELECT ludy_kernel.security_event_note(${caller}, ${name}, ${code}, ${target}::uuid)`.execute(this.#cells.controlPlane());
    } catch (error) {
      const sqlState = (error as { code?: unknown } | null)?.code;
      console.error(`[execute ${name}] SECURITY_EVENT_FAILED`, {
        orgId: target,
        actorType: actor.type,
        actorId: actorId(actor),
        refusal: code,
        sqlState: typeof sqlState === 'string' ? sqlState : null,
      });
    }
  }

  // Records a database-side MCP context entry refusal in the org's audit log (#3249) through a definer that verifies
  // the grant row itself (org, grant, user) without trusting the claim and bounds writes through refusal_tally. Best
  // effort: a failure is logged with ids and codes only and never replaces the caller's refusal.
  private async writeMcpEntryRefusalAudit(name: string, actor: UserActor, orgId: string, refusal: DomainError): Promise<void> {
    if (!actor.mcp || this.#mcpEntry === 'worker') return;
    const code = mcpEntryRefusalCode(refusal);
    if (code === null) return;
    if (!UUID_RE.test(orgId) || !UUID_RE.test(actor.mcp.grantId) || !UUID_RE.test(actor.userId)) return;
    const limits = this.refusalAudit === 'unbounded' ? DEFAULT_REFUSAL_AUDIT_LIMITS : this.refusalAudit;
    try {
      const db = await this.#cells.resolveTenant(orgId);
      await sql`
        SELECT ludy_kernel.mcp_entry_refusal_audit(
          ${orgId}::uuid,
          ${actor.mcp.grantId}::uuid,
          ${actor.userId}::uuid,
          ${name}::text,
          ${code}::text,
          ${limits.perActor}::integer,
          ${limits.perOrg}::integer,
          ${limits.reserve}::integer,
          ${limits.windowSeconds}::integer
        )`.execute(db);
    } catch (auditError) {
      const lost = toDomainError(auditError);
      const sqlState = auditError instanceof DomainError ? null : (auditError as { code?: unknown } | null)?.code;
      console.error(`[mcp entry ${name}] AUDIT_WRITE_FAILED`, {
        orgId,
        grantId: actor.mcp.grantId,
        actorId: actor.userId,
        refusal: code,
        error: lost.code,
        sqlState: typeof sqlState === 'string' ? sqlState : null,
      });
      if (contextTaint(auditError)) logInternal(`mcp entry ${name} refusal audit`, auditError, { orgId, actor });
    }
  }

  // Writes the denied/failed audit row of a nested command refused under ctx.tryRun (issue #429), in the calling
  // command's transaction once its handler returned (the nested command rolled back to its savepoint): the row writeRefusalAudit writes for
  // a refused top-level run of that command (its name, target, input hash and proposal, the refusal's code, rule and
  // the actor's session), plus the calling command and its command id, and under the same bound. A failed write fails
  // the calling command, which then commits nothing.
  private async writeNestedRefusalAudit(trx: Transaction<Database>, base: { orgId: string; actor: Actor }, refusal: CaughtRefusal): Promise<void> {
    if (!(await this.countRefusal(trx, refusal.command, refusal, base.actor, base.orgId))) return;
    await this.writeAudit(trx, {
      orgId: base.orgId,
      actor: base.actor,
      command: refusal.command,
      commandId: uuidv7(),
      outcome: refusal.outcome,
      input: refusal.input,
      target: refusal.target,
      proposalId: refusal.proposalId,
      detail: refusal.detail,
    });
  }

  // Counts the refusal in ludy_kernel.refusal_tally (in the refusal transaction, after the context is entered) and
  // answers whether its audit row is written. A failing count never suppresses the row: the count is rolled back to
  // a savepoint, logged with ids and codes only, and the row is written as without a bound.
  private async countRefusal(
    trx: Transaction<Database>,
    name: string,
    refusal: { code: string; security: boolean },
    actor: Actor,
    orgId: string,
  ): Promise<boolean> {
    const limits = this.refusalAudit;
    if (limits === 'unbounded') return true;
    // The tally is a table member mode never writes (a00_member_vy_forbid): its refusals are not counted, and the audit row is written as without a bound.
    if (actor.type === 'agent' && actor.memberVy === true) return true;
    const code = refusal.code;
    await sql`SAVEPOINT refusal_tally`.execute(trx);
    try {
      const { rows } = await sql<{ audit: boolean }>`
        SELECT ludy_kernel.refusal_tally_note(${name}, ${code}, ${refusal.security}::boolean,
          ${limits.perActor}::integer, ${limits.perOrg}::integer, ${limits.reserve}::integer,
          ${limits.windowSeconds}::integer) AS audit`.execute(trx);
      await sql`RELEASE SAVEPOINT refusal_tally`.execute(trx);
      return rows[0]?.audit !== false;
    } catch (tallyError) {
      await sql`ROLLBACK TO SAVEPOINT refusal_tally`.execute(trx);
      const sqlState = (tallyError as { code?: unknown } | null)?.code;
      console.error(`[execute ${name}] REFUSAL_TALLY_FAILED`, {
        orgId,
        actorType: actor.type,
        actorId: actorId(actor),
        refusal: code,
        sqlState: typeof sqlState === 'string' ? sqlState : null,
      });
      if (contextTaint(tallyError)) logInternal(`execute ${name} refusal tally`, tallyError, { orgId, actor });
      return true;
    }
  }

  // The audit row of a sensitive read (QueryDef.sensitive), committed in its own transaction before the read starts. The
  // transaction checks the session, enters the context and the access of the query first, so a caller who may not read
  // leaves no row and gets the refusal; then it writes one row (the query's name, the actor, the hash of its input, no
  // value) and commits. Any failure propagates: the handler never runs without its row.
  // `onEntered` runs once the context is entered, so a refusal after it is not counted as a pre-membership one (as in query()).
  private async auditSensitiveRead(def: QueryDef<unknown, unknown>, input: unknown, options: { actor: Actor; orgId: string }, onEntered: () => void, nowMs: number = Date.now()): Promise<void> {
    // Only a signed-in person reads sensitive data: an agent or the system never does (the Vy of an org reads no payroll). The
    // refusal is noted as a security event (system actors are not), and writes no audit row.
    if (options.actor.type !== 'user') {
      onEntered();
      await this.noteSecurityEvent(def.name, options.actor, options.orgId, 'FORBIDDEN');
      throw new DomainError('FORBIDDEN', 403, 'Truy vấn này chỉ dành cho người dùng', { rule: 'sensitive_user_only' });
    }
    // The record the read is about, named by a type of a fixed shape: a query's declaration cannot carry free text into the audit row.
    const target = def.target?.(input) ?? null;
    if (target !== null && !TARGET_TYPE.test(target.type)) throw new Error(`query ${def.name}: ${target.type} is not a target type`);
    // The facts a query adds to its audit row are names of fixed shape, never free text: audit rows reach the WORM archive and the org's export.
    const extra = def.auditDetail?.(input) ?? {};
    for (const [key, value] of Object.entries(extra)) {
      if (!AUDIT_DETAIL_KEY.test(key) || !TARGET_TYPE.test(value)) throw new Error(`query ${def.name}: audit detail ${key} is not a name`);
    }
    const db = await this.#cells.resolveTenant(options.orgId);
    const refused: { by: DomainError | null } = { by: null };
    try {
      await db.transaction().execute(async (trx) => {
        const entered = await this.enter(trx, options.actor, options.orgId);
        onEntered();
        // An app that is off is refused before the audit row, which says a read started: no sensitive read of an app that is off is recorded.
        await this.refuseIfAppOff(trx, options.orgId, entered, options.actor, def);
        try {
          this.authorizeQuery(def, options.actor, entered);
          this.requireQueryStepUp(def, options.actor, nowMs);
        } catch (error) {
          // Kept to be noted once the transaction is rolled back (below): noting needs a second connection, and a single-cell deployment
          // shares one pool between the cell and the control plane, so a refused caller would hold one while waiting for another.
          refused.by = toDomainError(error);
          throw error;
        }
        await this.writeAudit(trx, {
          orgId: options.orgId,
          actor: options.actor,
          command: def.name,
          commandId: uuidv7(),
          outcome: 'ok',
          input: stableStringify(input),
          target,
          proposalId: null,
          // The row says a read was started: the handler may still fail after it.
          detail: { ...extra, ...actorDetail(options.actor), read: 'sensitive', stage: 'before_read' },
          inputHash: this.sensitiveReadHash(options.orgId, options.actor, def.name, stableStringify(input)),
        });
      });
    } catch (error) {
      // A refusal of an established member is a security event (per caller, sampled), never an audit row; no input value goes with it.
      if (refused.by !== null) await this.noteSecurityEvent(def.name, options.actor, options.orgId, refused.by.code);
      throw error;
    }
  }

  // The vault of the subject keys for an actor that may use it: a signed-in user, in a deployment with its credential key.
  private subjectVaultFor(actor: Actor): SubjectVault {
    if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng được niêm phong hoặc mở dữ liệu cá nhân', { rule: 'subject_user_only' });
    if (!this.#subjectVault) throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa (CREDENTIAL_KEY)');
    return this.#subjectVault;
  }

  // Ensures the subject's data key (created when the org has none under the ref; two concurrent callers converge on the stored one), runs `fn`, and wipes the data key.
  private async withEnsuredSubjectKey<T>(vault: SubjectVault, trx: Transaction<Database>, orgId: string, ref: string, fn: (dataKey: Buffer, subjectId: string) => T | Promise<T>): Promise<T> {
    const subjectId = uuidv7();
    const fresh = vault.newDataKey(orgId, subjectId);
    let dataKey = fresh.dataKey;
    try {
      const { rows } = await sql<{ id: string; key_id: string; wrapped_key: Buffer }>`
        SELECT id, key_id, wrapped_key FROM ludy_kernel.subject_key_ensure(${subjectId}::uuid, ${ref}, ${fresh.keyId}, ${fresh.wrapped})`.execute(trx);
      const stored = rows[0];
      if (!stored) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      if (stored.id !== subjectId) {
        dataKey.fill(0);
        dataKey = vault.unwrap(orgId, stored.id, stored.key_id, stored.wrapped_key);
      }
      return await fn(dataKey, stored.id);
    } finally {
      dataKey.fill(0);
    }
  }

  // ctx.seal: the subject's key (created from a fresh data key when the org has none under the ref; two concurrent seals converge on the stored one), then the value.
  // Messages never carry the ref or the value: a ref can name a person.
  private async sealSubject(trx: Transaction<Database>, orgId: string, actor: Actor, ref: string, place: string, value: string): Promise<string> {
    const vault = this.subjectVaultFor(actor);
    if (!SUBJECT_REF.test(ref)) throw new Error('ctx.seal: the subject reference is malformed');
    if (!SEAL_PLACE.test(place)) throw new Error(`ctx.seal: ${place} is not a place`);
    return this.withEnsuredSubjectKey(vault, trx, orgId, ref, (dataKey, subjectId) => vault.seal(dataKey, orgId, subjectId, place, value));
  }

  // ctx.resealSubject: transfers sealed values from a staging subject ref to a target subject ref inside the runtime
  // without exposing plaintext to command handlers, preserving `open_sensitive_only`.
  private async resealSubjectItems(
    trx: Transaction<Database>,
    orgId: string,
    actor: Actor,
    fromRef: string,
    toRef: string,
    items: readonly { sealed: string; place: string }[],
  ): Promise<string[]> {
    const vault = this.subjectVaultFor(actor);
    if (!SUBJECT_REF.test(fromRef) || !SUBJECT_REF.test(toRef)) {
      throw new Error('ctx.resealSubject: the subject reference is malformed');
    }
    if (items.length === 0) return [];
    const parsed = items.map((item) => {
      const p = parseSealed(item.sealed);
      if (!p) throw new Error('ctx.resealSubject: not a sealed value');
      if (!SEAL_PLACE.test(item.place)) throw new Error(`ctx.resealSubject: ${item.place} is not a place`);
      return { ...p, place: item.place };
    });
    const ids = [...new Set(parsed.map((p) => p.subjectId))];
    const keys = new Map<string, { dataKey: Buffer; ref: string }>();
    try {
      const { rows } = await sql<{ id: string; key_id: string; wrapped_key: Buffer; ref: string }>`
        SELECT id, key_id, wrapped_key, ref FROM ludy_kernel.subject_key_wrapped(${ids}::uuid[])
      `.execute(trx);
      for (const row of rows) {
        keys.set(row.id, { dataKey: vault.unwrap(orgId, row.id, row.key_id, row.wrapped_key), ref: row.ref });
      }
      for (const p of parsed) {
        const key = keys.get(p.subjectId);
        if (!key) throw new SubjectKeyError('source subject key was erased');
        if (key.ref !== fromRef) throw new SubjectKeyError('sealed value belongs to another subject');
      }
      return await this.withEnsuredSubjectKey(vault, trx, orgId, toRef, (destKey, destSubjectId) =>
        parsed.map((p) => {
          const src = keys.get(p.subjectId)!;
          const plain = vault.open(src.dataKey, orgId, p.subjectId, p.place, p.packed);
          return vault.seal(destKey, orgId, destSubjectId, p.place, plain);
        }),
      );
    } finally {
      for (const key of keys.values()) key.dataKey.fill(0);
    }
  }

  // ctx.subjectHash: computes HMAC-SHA256 under a purpose-derived key from the subject's data key.
  // When `create` is true, creates the subject key if missing; when false, looks up an existing key and returns null if absent or shredded.
  private async hashSubject(trx: Transaction<Database>, orgId: string, actor: Actor, ref: string, purpose: string, value: string, create: boolean): Promise<string | null> {
    const vault = this.subjectVaultFor(actor);
    if (!SUBJECT_REF.test(ref)) throw new Error('ctx.subjectHash: the subject reference is malformed');
    assertSubjectHashInput(purpose, value);
    if (create) {
      return this.withEnsuredSubjectKey(vault, trx, orgId, ref, (dataKey, subjectId) => vault.hash(dataKey, orgId, subjectId, purpose, value));
    }
    const { rows } = await sql<{ id: string; key_id: string; wrapped_key: Buffer }>`
      SELECT id, key_id, wrapped_key FROM ludy_kernel.subject_key_by_ref(${ref})`.execute(trx);
    const stored = rows[0];
    if (!stored) return null;
    const dataKey = vault.unwrap(orgId, stored.id, stored.key_id, stored.wrapped_key);
    try {
      return vault.hash(dataKey, orgId, stored.id, purpose, value);
    } finally {
      dataKey.fill(0);
    }
  }

  // ctx.open and ctx.openMany: one lookup of the wrapped keys of the subjects named, then the values opened here. A subject with no key row reads as erased.
  // A value whose subject is not the one the caller says the row belongs to does not open.
  private async openSealed(trx: Transaction<Database>, orgId: string, actor: Actor, items: readonly { sealed: string; place: string; ref: string }[], canOpen: boolean): Promise<(string | ErasedValue)[]> {
    if (!canOpen) throw new DomainError('FORBIDDEN', 403, 'Chỉ truy vấn nhạy cảm (có ghi nhật ký) được mở dữ liệu cá nhân', { rule: 'open_sensitive_only' });
    const vault = this.subjectVaultFor(actor);
    const parsed = items.map((item) => {
      const p = parseSealed(item.sealed);
      if (!p) throw new Error('ctx.open: not a sealed value');
      if (!SEAL_PLACE.test(item.place)) throw new Error(`ctx.open: ${item.place} is not a place`);
      if (!SUBJECT_REF.test(item.ref)) throw new Error('ctx.open: the subject reference is malformed');
      return { ...p, place: item.place, ref: item.ref };
    });
    const ids = [...new Set(parsed.map((p) => p.subjectId))];
    const keys = new Map<string, { dataKey: Buffer; ref: string }>();
    try {
      if (ids.length > 0) {
        const { rows } = await sql<{ id: string; key_id: string; wrapped_key: Buffer; ref: string }>`SELECT id, key_id, wrapped_key, ref FROM ludy_kernel.subject_key_wrapped(${ids}::uuid[])`.execute(trx);
        for (const row of rows) keys.set(row.id, { dataKey: vault.unwrap(orgId, row.id, row.key_id, row.wrapped_key), ref: row.ref });
      }
      return parsed.map((p) => {
        const key = keys.get(p.subjectId);
        if (!key) return { erased: true as const };
        if (key.ref !== p.ref) throw new SubjectKeyError('sealed value belongs to another subject');
        return vault.open(key.dataKey, orgId, p.subjectId, p.place, p.packed);
      });
    } finally {
      for (const key of keys.values()) key.dataKey.fill(0);
    }
  }

  async query<O = unknown>(name: string, rawInput: unknown, options: { actor: Actor; orgId: string }): Promise<O> {
    const def = this.#queries.get(name);
    guardBot(options.actor, undefined);
    if (!def) throw new DomainError('QUERY_NOT_FOUND', 404, `Không có truy vấn ${name}`);
    const input = parseInput(def.input, rawInput);
    const nowMs = Date.now();
    let reached = false;
    // Whether the audit row of a sensitive read committed: a refusal the read itself then meets is noted too.
    let audited = false;
    try {
      const db = await this.#cells.resolveTenant(options.orgId);
      if (def.sensitive) {
        refuseStreamed(def);
        await this.auditSensitiveRead(def, input, options, () => {
          reached = true;
        }, nowMs);
        audited = true;
        reached = false;
      }
      // A query of Vy in member mode reads one snapshot (REPEATABLE READ, as a streamed query does), so the member's rights it entered with
      // and the rows it reads belong to the same instant: a result or a note changed between two reads of one query is never half seen.
      const memberMode = options.actor.type === 'agent' && options.actor.memberVy === true;
      const tx = memberMode ? db.transaction().setIsolationLevel('repeatable read') : db.transaction();
      return await tx.execute(async (trx) => {
        // The session check may record a first-seen session, so it runs before the transaction turns read-only.
        await this.checkSession(trx, options.actor, options.orgId);
        await sql`SET TRANSACTION READ ONLY`.execute(trx);
        const entered = await this.enterContext(trx, options.actor, options.orgId);
        reached = true;
        await this.refuseIfAppOff(trx, options.orgId, entered, options.actor, def);
        this.authorizeQuery(def, options.actor, entered);
        refuseStreamed(def);
        this.requireQueryStepUp(def, options.actor, nowMs);
        return (await def.handler(this.queryContext(trx.withPlugin(refuseTransactionControl(name)), options.orgId, options.actor, entered, def.sensitive === true), input)) as O;
      });
    } catch (error) {
      const domain = toDomainError(error);
      if (!reached) {
        if (isPreMembershipRefusal(domain)) await this.noteSecurityEvent(name, options.actor, options.orgId, specificRefusal(domain));
        if (options.actor.type === 'user' && options.actor.mcp) {
          await this.writeMcpEntryRefusalAudit(name, options.actor, options.orgId, domain);
        }
      } else if (this.shouldNoteQueryRefusal(def, audited, domain)) {
        await this.noteSecurityEvent(name, options.actor, options.orgId, domain.code);
      }
      if (domain.code === 'INTERNAL') logInternal(`query ${name}`, error, options);
      throw domain;
    }
  }

  /**
   * Runs a query inside the read-only member_briefing context (ADR-0049 amendment):
   * enters ludy_kernel.enter_member_briefing_context inside a REPEATABLE READ, READ ONLY transaction
   * on the worker pool and admits only queries that opt into `memberBriefing` and match the member's role.
   */
  async runAsMemberBriefing<O = unknown>(
    name: string,
    rawInput: unknown,
    options: MemberBriefingOptions,
  ): Promise<O> {
    const def = this.#queries.get(name);
    if (!def) throw new DomainError('QUERY_NOT_FOUND', 404, `Không có truy vấn ${name}`);
    if (!UUID_RE.test(options.orgId) || !UUID_RE.test(options.memberUserId) || !UUID_RE.test(options.mailId)) {
      throw new DomainError('FORBIDDEN', 403, 'Ngữ cảnh bản tin không hợp lệ', { rule: 'member_briefing_context' });
    }
    if (def.stream) {
      throw new DomainError('FORBIDDEN', 403, 'Vy không được xem nội dung này', { rule: 'member_briefing_access' });
    }
    if (def.sensitive) {
      await this.noteSecurityEvent(name, { type: 'agent', agentId: options.mailId, runId: options.mailId }, options.orgId, 'FORBIDDEN');
      throw new DomainError('FORBIDDEN', 403, 'Truy vấn này chỉ dành cho người dùng', { rule: 'sensitive_user_only' });
    }
    const input = parseInput(def.input, rawInput);
    const briefingActor: AgentActor = Object.freeze({ type: 'agent', agentId: options.mailId, runId: options.mailId });
    let reached = false;
    try {
      const db = await this.#cells.resolveTenant(options.orgId);
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`SET TRANSACTION READ ONLY`.execute(trx);
          const { rows } = await sql<{
            entered: { role: string; member: string; mail: string; maxRisk: string; tainted: boolean };
          }>`
            SELECT ludy_kernel.enter_member_briefing_context(${options.orgId}::uuid, ${options.memberUserId}::uuid, ${options.mailId}::uuid) AS entered`.execute(
            trx,
          );
          const got = rows[0]?.entered;
          const role = got?.role;
          if (
            !got ||
            got.member !== options.memberUserId ||
            got.mail !== options.mailId ||
            got.maxRisk !== 'R0' ||
            got.tainted !== true ||
            (role !== 'owner' && role !== 'admin' && role !== 'member')
          ) {
            throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
          }
          const entered: Entered = {
            role: null,
            agent: null,
            memberVy: null,
            memberBriefing: {
              memberUserId: got.member,
              mailId: got.mail,
              role,
              maxRisk: 'R0',
              tainted: true,
            },
          };
          reached = true;
          await this.refuseIfAppOff(trx, options.orgId, entered, briefingActor, def);
          this.authorizeQuery(def, briefingActor, entered);
          refuseStreamed(def);
          this.requireQueryStepUp(def, briefingActor);
          const allowedReads = new Set<string>(def.memberBriefing?.reads ?? []);
          return (await def.handler(
            this.queryContext(trx.withPlugin(refuseTransactionControl(name)), options.orgId, briefingActor, entered, false, allowedReads),
            input,
          )) as O;
        });
    } catch (error) {
      const domain = toDomainError(error);
      if (!reached && isPreMembershipRefusal(domain)) await this.noteSecurityEvent(name, briefingActor, options.orgId, specificRefusal(domain));
      if (domain.code === 'INTERNAL') logInternal(`briefing query ${name}`, error, { orgId: options.orgId, actor: briefingActor });
      throw domain;
    }
  }

  /**
   * Runs a streamed query (QueryDef.stream) and hands its batches to `sink` while it reads, in one REPEATABLE READ,
   * READ ONLY transaction of the org with the same session, context and access checks as query(). The snapshot is
   * taken at the transaction's first statement, so every batch sees the database as of one instant; the transaction
   * stays open until the handler returns, so a long stream holds back vacuum for that long.
   */
  async stream<O = unknown>(name: string, rawInput: unknown, options: { actor: Actor; orgId: string }, sink: QuerySink): Promise<O> {
    const def = this.#queries.get(name);
    guardBot(options.actor, undefined);
    if (!def) throw new DomainError('QUERY_NOT_FOUND', 404, `Không có truy vấn ${name}`);
    if (!def.stream) throw new DomainError('NOT_STREAMED', 400, `Truy vấn ${name} không đọc theo luồng`);
    const input = parseInput(def.input, rawInput);
    const nowMs = Date.now();
    let reached = false;
    let audited = false;
    try {
      const db = await this.#cells.resolveTenant(options.orgId);
      if (def.sensitive) {
        await this.auditSensitiveRead(def, input, options, () => {
          reached = true;
        }, nowMs);
        audited = true;
        reached = false;
      }
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await this.checkSession(trx, options.actor, options.orgId);
          await sql`SET TRANSACTION READ ONLY`.execute(trx);
          // The transaction is idle while the sink stores a batch (an 8 MiB export chunk to a bucket can take longer
          // than the pool's 10 s idle-in-transaction limit); every statement keeps the pool's statement_timeout.
          await sql`SET LOCAL idle_in_transaction_session_timeout = ${sql.lit(`${STREAM_IDLE_MINUTES}min`)}`.execute(trx);
          const entered = await this.enterContext(trx, options.actor, options.orgId);
          reached = true;
          await this.refuseIfAppOff(trx, options.orgId, entered, options.actor, def);
          this.authorizeQuery(def, options.actor, entered);
          this.requireQueryStepUp(def, options.actor, nowMs);
          return (await def.handler(this.queryContext(trx.withPlugin(refuseTransactionControl(name)), options.orgId, options.actor, entered, def.sensitive === true), input, sink)) as O;
        });
    } catch (error) {
      const domain = toDomainError(error);
      if (!reached) {
        if (isPreMembershipRefusal(domain)) await this.noteSecurityEvent(name, options.actor, options.orgId, specificRefusal(domain));
        if (options.actor.type === 'user' && options.actor.mcp) {
          await this.writeMcpEntryRefusalAudit(name, options.actor, options.orgId, domain);
        }
      } else if (this.shouldNoteQueryRefusal(def, audited, domain)) {
        await this.noteSecurityEvent(name, options.actor, options.orgId, domain.code);
      }
      if (domain.code === 'INTERNAL') logInternal(`stream ${name}`, error, options);
      throw domain;
    }
  }

  // Org-less reads for a signed-in user (listing orgs): one transaction on the control plane that starts with the
  // session status check. Only definer functions are callable. Creating an org is a command: executeOrgless().
  async forUser<O>(actor: UserActor, fn: (db: Db) => Promise<O>): Promise<O> {
    try {
      return await this.#cells.controlPlane().transaction().execute(async (trx) => {
        await this.checkSession(trx, actor, null);
        return fn(trx);
      });
    } catch (error) {
      const domain = toDomainError(error);
      if (domain.code === 'INTERNAL') logInternal('forUser', error, { actor });
      throw domain;
    }
  }

  // Org-less machinery work without a user (inbound email), on the control plane. User work goes through forUser().
  async orgless<O>(fn: (db: Db) => Promise<O>): Promise<O> {
    try {
      return await fn(this.#cells.controlPlane());
    } catch (error) {
      const domain = toDomainError(error);
      if (domain.code === 'INTERNAL') logInternal('orgless', error);
      throw domain;
    }
  }
}
// Nor can a method be replaced on the class (#1766).
Object.freeze(Runtime.prototype);
Object.freeze(Runtime);
