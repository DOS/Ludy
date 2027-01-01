// SPDX-License-Identifier: AGPL-3.0-only
// Telegram bot chats (#3132) against recorded Bot API answers and update shapes from the plan (docs/plan/conversations-channels.md section 4.2,
// [M] and [S] until the live check settles them); no live call. These tests pin what the code does with each shape, so a correction from a
// real update changes one line and one expectation.
import { describe, expect, it } from 'vitest';
import {
  ConversationNoticeError,
  TELEGRAM_CHAT_UPDATES,
  TELEGRAM_HOOK_PATTERN,
  TELEGRAM_MEDIA_HOSTS,
  TELEGRAM_PHOTO_MAX_BYTES,
  TelegramConversations,
  deleteTelegramWebhook,
  newTelegramHookId,
  parseTelegramChatNotice,
  setTelegramWebhook,
  telegramBotId,
  telegramBusinessState,
  telegramChatEvents,
  telegramHookSecret,
  telegramHookSecretOk,
  wrapTelegramChatNotice,
  type ConversationMediaInput,
  type ConversationReplyInput,
  type Fetch,
} from '../src/index.ts';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw1';
const SECRET = JSON.stringify({ botToken: TOKEN, username: 'quanpho' });
const KEY = Buffer.alloc(32, 7);
const OLD_KEY = Buffer.alloc(32, 9);
// 2026-11-13 in seconds.
const DATE = 1_794_500_000;

describe('the hook id and its secret', () => {
  it('makes a 43-character id of 32 random bytes, never the same twice', () => {
    const a = newTelegramHookId();
    const b = newTelegramHookId();
    expect(a).toMatch(TELEGRAM_HOOK_PATTERN);
    expect(a).not.toBe(b);
  });

  it('derives a secret Telegram accepts as secret_token (1 to 256 of A-Za-z0-9_-), the same for the same hook and key', () => {
    const hook = newTelegramHookId();
    const secret = telegramHookSecret(KEY, hook);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(telegramHookSecret(KEY, hook)).toBe(secret);
    // Another hook or another key, another secret; the secret is not the hook.
    expect(telegramHookSecret(KEY, newTelegramHookId())).not.toBe(secret);
    expect(telegramHookSecret(OLD_KEY, hook)).not.toBe(secret);
    expect(secret).not.toBe(hook);
  });

  it('checks the header against the hook in the path: only the right secret passes, under the current key or the one it replaces', () => {
    const hook = newTelegramHookId();
    const ok = (header: string | undefined, over: Partial<{ hook: string; keys: Buffer[] }> = {}) => telegramHookSecretOk({ hook: over.hook ?? hook, header, keys: over.keys ?? [KEY] });
    expect(ok(telegramHookSecret(KEY, hook))).toBe(true);
    // A key rotation that keeps the old key keeps the webhook.
    expect(ok(telegramHookSecret(OLD_KEY, hook), { keys: [KEY, OLD_KEY] })).toBe(true);
    // The secret of another hook, of another key, a missing, empty, short or long header, and an id that is no hook: all the same refusal.
    expect(ok(telegramHookSecret(KEY, newTelegramHookId()))).toBe(false);
    expect(ok(telegramHookSecret(OLD_KEY, hook))).toBe(false);
    expect(ok(undefined)).toBe(false);
    expect(ok('')).toBe(false);
    expect(ok(telegramHookSecret(KEY, hook).slice(1))).toBe(false);
    expect(ok(`${telegramHookSecret(KEY, hook)}a`)).toBe(false);
    expect(ok(hook)).toBe(false);
    expect(ok(telegramHookSecret(KEY, 'short'), { hook: 'short' })).toBe(false);
    expect(ok(telegramHookSecret(KEY, hook), { keys: [] })).toBe(false);
  });

  it('takes the bot id from the token and knows no secret of it', () => {
    expect(telegramBotId(TOKEN)).toBe('123456789');
  });
});

const message = (over: Record<string, unknown> = {}, from: Record<string, unknown> = {}) => ({
  update_id: 1,
  message: {
    message_id: 5,
    from: { id: 111, is_bot: false, first_name: 'An', last_name: 'Nguyễn', username: 'an_ng', language_code: 'vi', ...from },
    chat: { id: 111, first_name: 'An', type: 'private' },
    date: DATE,
    text: 'Shop còn hàng không?',
    ...over,
  },
});

describe('the events of an update', () => {
  it('reads a private message: the thread is the chat, the customer is the sender, the name is first and last name', () => {
    expect(telegramChatEvents(message())).toEqual([
      // A message id is unique inside one chat only [O], so the stored id names the chat.
      { kind: 'direct', threadId: '111', messageId: '111:5', direction: 'in', contact: { id: '111', name: 'An Nguyễn' }, text: 'Shop còn hàng không?', at: new Date(DATE * 1000).toISOString() },
    ]);
  });

  it('falls back to the username for a name, and to none', () => {
    expect(telegramChatEvents(message({}, { first_name: undefined, last_name: undefined }))[0]?.contact).toEqual({ id: '111', name: 'an_ng' });
    expect(telegramChatEvents(message({}, { first_name: ' ', last_name: undefined, username: undefined }))[0]?.contact).toEqual({ id: '111' });
  });

  it('keeps a photo whose sizes cannot be read as a placeholder line with its caption, and never the file id in the text', () => {
    // Sizes without their pixels read as no photo (a real size always has both), so the line is all that is kept.
    const update = message({ text: undefined, caption: 'Cái này', photo: [{ file_id: 'small', width: 90 }, { file_id: 'big', width: 800 }] });
    const [event] = telegramChatEvents(update);
    expect(event?.text).toBe('Cái này\n[Khách gửi ảnh]');
    expect(event?.attachments).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain('big');
  });

  it('names the other kinds of message by a placeholder', () => {
    for (const [field, line] of [['sticker', '[Khách gửi nhãn dán]'], ['voice', '[Khách gửi tin nhắn thoại]'], ['video', '[Khách gửi video]'], ['document', '[Khách gửi tệp]'], ['location', '[Khách gửi vị trí]'], ['contact', '[Khách gửi danh bạ]']] as const) {
      expect(telegramChatEvents(message({ text: undefined, [field]: { x: 1 } }))[0]?.text).toBe(line);
    }
  });

  it('extracts voice, audio, video, video_note and document attachments by file_id (#9833)', () => {
    expect(telegramChatEvents(message({ text: undefined, voice: { file_id: 'AwACAgIAAxkBA', duration: 18 } }))[0]?.attachments).toEqual([
      { kind: 'audio', mediaRef: 'AwACAgIAAxkBA', durationSeconds: 18 },
    ]);
    expect(telegramChatEvents(message({ text: undefined, audio: { file_id: 'CQACAgIAAxkBA', file_name: 'note.mp3', duration: 42 } }))[0]?.attachments).toEqual([
      { kind: 'audio', mediaRef: 'CQACAgIAAxkBA', fileName: 'note.mp3', durationSeconds: 42 },
    ]);
    expect(telegramChatEvents(message({ text: undefined, video: { file_id: 'BAACAgIAAxkBA', file_name: 'demo.mp4', duration: 9 } }))[0]?.attachments).toEqual([
      { kind: 'video', mediaRef: 'BAACAgIAAxkBA', fileName: 'demo.mp4', durationSeconds: 9 },
    ]);
    expect(telegramChatEvents(message({ text: undefined, video_note: { file_id: 'DQACAgIAAxkBA', duration: 12 } }))[0]?.attachments).toEqual([
      { kind: 'video', mediaRef: 'DQACAgIAAxkBA', durationSeconds: 12 },
    ]);
    expect(telegramChatEvents(message({ text: undefined, document: { file_id: 'BQACAgIAAxkBA', file_name: 'hop-dong.pdf' } }))[0]?.attachments).toEqual([
      { kind: 'file', mediaRef: 'BQACAgIAAxkBA', fileName: 'hop-dong.pdf' },
    ]);
  });

  it('gives nothing for a group, a channel, a bot, an edit, a service message, a missing id or a date out of range', () => {
    expect(telegramChatEvents(message({ chat: { id: -100123, type: 'supergroup' } }))).toEqual([]);
    expect(telegramChatEvents(message({ chat: { id: -100123, type: 'channel' } }))).toEqual([]);
    expect(telegramChatEvents(message({}, { is_bot: true }))).toEqual([]);
    expect(telegramChatEvents({ update_id: 2, edited_message: message().message })).toEqual([]);
    expect(telegramChatEvents(message({ text: undefined, new_chat_members: [] }))).toEqual([]);
    expect(telegramChatEvents(message({ message_id: undefined }))).toEqual([]);
    expect(telegramChatEvents(message({ date: 3600 }))).toEqual([]);
    expect(telegramChatEvents(message({ date: Date.now() / 1000 + 10 * 86_400 }))).toEqual([]);
    expect(telegramChatEvents(null)).toEqual([]);
    expect(telegramChatEvents([])).toEqual([]);
    expect(telegramChatEvents({ update_id: 3 })).toEqual([]);
  });

  it('removes a NUL character, which PostgreSQL refuses in text', () => {
    expect(telegramChatEvents(message({ text: 'a\u0000b' }))[0]?.text).toBe('ab');
  });
});

describe('the notice the route parks', () => {
  const hook = newTelegramHookId();
  const raw = Buffer.from(JSON.stringify(message()), 'utf8');

  it('wraps the update unchanged and reads it back: the hook is the account, and no org is anywhere', () => {
    const body = wrapTelegramChatNotice(hook, raw);
    expect(JSON.parse(body.toString('utf8'))).toEqual({ v: 1, hook, update: message() });
    const notice = parseTelegramChatNotice(body);
    expect(notice.accountId).toBe(hook);
    expect(notice.events).toHaveLength(1);
    expect(notice.connectionId).toBeUndefined();
  });

  it('is malformed for an empty or oversized body, bad JSON, another version, or a hook of the wrong shape', () => {
    const malformed = (body: Uint8Array) => {
      try {
        parseTelegramChatNotice(body);
        return false;
      } catch (error) {
        return error instanceof ConversationNoticeError && error.reason === 'malformed';
      }
    };
    expect(malformed(Buffer.alloc(0))).toBe(true);
    expect(malformed(Buffer.alloc(200_000, 'a'))).toBe(true);
    expect(malformed(Buffer.from('{nope', 'utf8'))).toBe(true);
    expect(malformed(Buffer.from(JSON.stringify({ v: 2, hook, update: {} }), 'utf8'))).toBe(true);
    expect(malformed(Buffer.from(JSON.stringify({ v: 1, hook: 'short', update: {} }), 'utf8'))).toBe(true);
    expect(malformed(Buffer.from('[]', 'utf8'))).toBe(true);
    expect(malformed(wrapTelegramChatNotice(hook, raw))).toBe(false);
  });

  it('gives a notice with no event for an update that is no customer message', () => {
    const body = wrapTelegramChatNotice(hook, Buffer.from(JSON.stringify({ update_id: 9, edited_message: message().message }), 'utf8'));
    expect(parseTelegramChatNotice(body)).toEqual({ accountId: hook, events: [] });
  });
});

type Sent = { method: string; token: string; json: Record<string, unknown> };
function bot(answers: Array<{ status?: number; body: unknown } | Error>) {
  const calls: Sent[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const [, tokenPart, method] = new URL(input).pathname.split('/') as [string, string, string];
    calls.push({ method, token: tokenPart.replace(/^bot/, ''), json: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    const answer = answers.shift() ?? { status: 500, body: { ok: false, error_code: 500, description: 'no answer' } };
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}
const ok = (result: unknown) => ({ body: { ok: true, result } });
const fail = (status: number, description: string, extra: Record<string, unknown> = {}) => ({ status, body: { ok: false, error_code: status, description, ...extra } });

const reply = (over: Partial<ConversationReplyInput> = {}): ConversationReplyInput => ({
  externalAccountId: '-1001234567890',
  secret: SECRET,
  kind: 'direct',
  threadId: '111',
  postId: null,
  contactId: '111',
  text: 'Dạ còn ạ, anh chị cần size nào?',
  callKey: 'call-1',
  ...over,
});

describe('a reply through sendMessage', () => {
  it('sends plain text to the chat once, with no parse mode and never a paid broadcast, and names the message by its id', async () => {
    const { calls, fetchImpl } = bot([ok({ message_id: 42 })]);
    const adapter = new TelegramConversations({ fetch: fetchImpl });
    expect(await adapter.reply(reply())).toEqual({ kind: 'accepted', externalId: '111:42' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'sendMessage', token: TOKEN, json: { chat_id: '111', text: 'Dạ còn ạ, anh chị cần size nào?' } });
    expect(Object.keys(calls[0]?.json ?? {}).sort()).toEqual(['chat_id', 'text']);
    expect(JSON.stringify(calls[0]?.json)).not.toMatch(/allow_paid_broadcast|parse_mode/);
  });

  it('refuses before any call: no token, a comment thread, a bad chat id, an empty or too long text', async () => {
    const { calls, fetchImpl } = bot([]);
    const adapter = new TelegramConversations({ fetch: fetchImpl });
    expect(await adapter.reply(reply({ secret: '{}' }))).toMatchObject({ kind: 'rejected', error: 'token_expired', code: 'TELEGRAM_NO_TOKEN' });
    expect(await adapter.reply(reply({ kind: 'comment_thread' }))).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'TELEGRAM_DIRECT_ONLY' });
    expect(await adapter.reply(reply({ threadId: 'abc' }))).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'TELEGRAM_BAD_CHAT' });
    expect(await adapter.reply(reply({ text: '' }))).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'TELEGRAM_TEXT_LENGTH' });
    expect(await adapter.reply(reply({ text: 'a'.repeat(4097) }))).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'TELEGRAM_TEXT_LENGTH' });
    expect(calls).toHaveLength(0);
  });

  it('maps a blocked bot to permission, a 429 to rate_limited with the time Telegram says, and a wrong token to token_expired', async () => {
    const { fetchImpl } = bot([fail(403, 'Forbidden: bot was blocked by the user'), fail(429, 'Too Many Requests: retry after 7', { parameters: { retry_after: 7 } }), fail(401, 'Unauthorized'), fail(400, 'Bad Request: chat not found'), fail(403, 'Forbidden: user is deactivated')]);
    const adapter = new TelegramConversations({ fetch: fetchImpl, sleep: async () => undefined });
    expect(await adapter.reply(reply({ threadId: '1' }))).toEqual({ kind: 'rejected', error: 'permission', code: 'TELEGRAM_BOT_BLOCKED' });
    const limited = await adapter.reply(reply({ threadId: '2' }));
    expect(limited).toMatchObject({ kind: 'rejected', error: 'rate_limited', code: 'TELEGRAM_429' });
    expect((limited as { retryAt?: Date }).retryAt).toBeInstanceOf(Date);
    expect(await adapter.reply(reply({ threadId: '3' }))).toEqual({ kind: 'rejected', error: 'token_expired', code: 'TELEGRAM_TOKEN_REFUSED' });
    expect(await adapter.reply(reply({ threadId: '4' }))).toEqual({ kind: 'rejected', error: 'bad_request', code: 'TELEGRAM_CHAT_NOT_FOUND' });
    expect(await adapter.reply(reply({ threadId: '5' }))).toEqual({ kind: 'rejected', error: 'permission', code: 'TELEGRAM_USER_GONE' });
  });

  it('leaves an unclear answer to a person: a server error, a dropped connection, or an answer with no message id is unknown', async () => {
    const { fetchImpl } = bot([fail(502, 'Bad Gateway'), new Error('socket hang up'), ok({})]);
    const adapter = new TelegramConversations({ fetch: fetchImpl, sleep: async () => undefined });
    expect(await adapter.reply(reply({ threadId: '1' }))).toEqual({ kind: 'unknown', code: 'TELEGRAM_502' });
    expect(await adapter.reply(reply({ threadId: '2' }))).toEqual({ kind: 'unknown', code: 'NETWORK' });
    expect(await adapter.reply(reply({ threadId: '3' }))).toEqual({ kind: 'unknown', code: 'TELEGRAM_NO_MESSAGE_ID' });
  });

  it('paces two messages to one chat about a second apart, and does not delay another chat', async () => {
    const { fetchImpl } = bot([ok({ message_id: 1 }), ok({ message_id: 2 }), ok({ message_id: 3 })]);
    let now = 1_000_000;
    const slept: number[] = [];
    const adapter = new TelegramConversations({ fetch: fetchImpl, now: () => now, sleep: async (ms) => void slept.push(ms) });
    await adapter.reply(reply({ threadId: '10' }));
    now += 300;
    await adapter.reply(reply({ threadId: '10' }));
    await adapter.reply(reply({ threadId: '11' }));
    expect(slept).toEqual([700]);
  });
});

describe('turning the webhook on and off', () => {
  const secretToken = telegramHookSecret(KEY, newTelegramHookId());

  it('sets the webhook with the secret and only the updates the slice reads, and returns nothing of either', async () => {
    const { calls, fetchImpl } = bot([ok(true)]);
    const url = 'https://ludy.example.com/api/channels/telegram/webhook/x';
    const result = await setTelegramWebhook(TOKEN, { url, secretToken }, fetchImpl);
    expect(result).toEqual({ kind: 'done' });
    expect(calls[0]).toMatchObject({ method: 'setWebhook', token: TOKEN, json: { url, secret_token: secretToken, allowed_updates: [...TELEGRAM_CHAT_UPDATES] } });
    expect(JSON.stringify(result)).not.toContain(secretToken);
  });

  it('says why it failed in a code and whether asking again may help, and never puts the token, the url or the secret in it', async () => {
    const { fetchImpl } = bot([fail(400, 'Bad Request: bad webhook: HTTPS url must be provided for webhook'), fail(401, 'Unauthorized'), fail(429, 'Too Many Requests', { parameters: { retry_after: 3 } }), fail(502, 'Bad Gateway'), new Error('offline')]);
    const set = () => setTelegramWebhook(TOKEN, { url: 'http://x.test/h', secretToken }, fetchImpl);
    const results = [await set(), await set(), await set(), await set(), await set()];
    expect(results).toEqual([
      { kind: 'failed', retry: false, code: 'TELEGRAM_WEBHOOK_REFUSED' },
      { kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' },
      { kind: 'failed', retry: true, code: 'TELEGRAM_429' },
      { kind: 'failed', retry: true, code: 'TELEGRAM_502' },
      { kind: 'failed', retry: true, code: 'NETWORK' },
    ]);
    for (const text of results.map((r) => JSON.stringify(r))) expect(text).not.toMatch(/AAH|secret|http/);
  });

  it('deletes the webhook with no arguments', async () => {
    const { calls, fetchImpl } = bot([ok(true), fail(401, 'Unauthorized')]);
    expect(await deleteTelegramWebhook(TOKEN, fetchImpl)).toEqual({ kind: 'done' });
    expect(calls[0]).toMatchObject({ method: 'deleteWebhook', token: TOKEN, json: {} });
    expect(await deleteTelegramWebhook(TOKEN, fetchImpl)).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' });
  });

  it('turns chats on through the adapter: the address and the secret are built from the hook and the key, and nothing of them comes back', async () => {
    const { calls, fetchImpl } = bot([ok(true), ok(true)]);
    const adapter = new TelegramConversations({ fetch: fetchImpl });
    const hook = newTelegramHookId();
    const input = { secret: SECRET, on: true, hook, baseUrl: 'https://ludy.example.com/', key: KEY, takenBotIds: ['999'] };
    const on = await adapter.chatHook(input);
    expect(on).toEqual({ kind: 'done', botId: '123456789' });
    expect(calls[0]).toMatchObject({ method: 'setWebhook', token: TOKEN, json: { url: `https://ludy.example.com/api/channels/telegram/webhook/${hook}`, secret_token: telegramHookSecret(KEY, hook), allowed_updates: [...TELEGRAM_CHAT_UPDATES] } });
    expect(JSON.stringify(on)).not.toMatch(new RegExp(`${hook}|${telegramHookSecret(KEY, hook)}`));
    const off = await adapter.chatHook({ ...input, on: false });
    expect(off).toEqual({ kind: 'done', botId: '123456789' });
    expect(calls[1]).toMatchObject({ method: 'deleteWebhook', json: {} });
  });

  it('refuses chats on before any call: the same bot already answers, a plain-http address, no key, no token', async () => {
    const { calls, fetchImpl } = bot([]);
    const adapter = new TelegramConversations({ fetch: fetchImpl });
    const base = { secret: SECRET, on: true, hook: newTelegramHookId(), baseUrl: 'https://ludy.example.com', key: KEY, takenBotIds: [] as string[] };
    expect(await adapter.chatHook({ ...base, takenBotIds: ['123456789'] })).toEqual({ kind: 'failed', retry: false, code: 'BOT_IN_USE' });
    expect(await adapter.chatHook({ ...base, baseUrl: 'http://localhost:8080' })).toEqual({ kind: 'failed', retry: false, code: 'WEBHOOK_NEEDS_HTTPS' });
    expect(await adapter.chatHook({ ...base, key: null })).toEqual({ kind: 'failed', retry: false, code: 'NO_HOOK_KEY' });
    expect(await adapter.chatHook({ ...base, secret: '{}' })).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_NO_TOKEN' });
    expect(calls).toHaveLength(0);
  });

  it('reads current webhook url via getWebhookInfo without leaking token', async () => {
    const hook = newTelegramHookId();
    const { fetchImpl } = bot([
      ok({ url: `https://ludy.example.com/api/channels/telegram/webhook/${hook}` }),
      ok({ url: `https://old.example.com/api/channels/telegram/webhook/${hook}` }),
      ok({ url: `https://old.example.com/api/channels/telegram/webhook/${hook}` }),
      ok({ url: '' }),
      ok({ something: 'bad' }),
      fail(502, `Bad Gateway ${TOKEN}`),
    ]);
    const adapter = new TelegramConversations({ fetch: fetchImpl });
    expect(adapter.chatHookBotId(SECRET)).toBe('123456789');
    expect(adapter.chatHookBotId('{}')).toBeNull();
    expect(await adapter.chatHookInfo({ secret: SECRET, hook, baseUrl: 'https://ludy.example.com/' })).toEqual({
      kind: 'ok',
      url: `https://ludy.example.com/api/channels/telegram/webhook/${hook}`,
      matchesHook: true,
      matchesHookPath: true,
    });
    expect(await adapter.chatHookInfo({ secret: SECRET, hook, baseUrl: 'https://ludy.example.com' })).toEqual({
      kind: 'ok',
      url: `https://old.example.com/api/channels/telegram/webhook/${hook}`,
      matchesHook: false,
      matchesHookPath: true,
    });
    expect(await adapter.chatHookInfo({ secret: SECRET, hook, baseUrl: '' })).toEqual({
      kind: 'ok',
      url: `https://old.example.com/api/channels/telegram/webhook/${hook}`,
      matchesHook: false,
      matchesHookPath: true,
    });
    expect(await adapter.chatHookInfo({ secret: SECRET, hook, baseUrl: 'https://ludy.example.com' })).toEqual({
      kind: 'ok',
      url: '',
      matchesHook: false,
      matchesHookPath: false,
    });
    expect(await adapter.chatHookInfo({ secret: SECRET })).toEqual({ kind: 'failed', retry: true, code: 'TG_WEBHOOK_INFO_SHAPE' });
    const failed = await adapter.chatHookInfo({ secret: SECRET });
    expect(failed).toEqual({ kind: 'failed', retry: true, code: 'TELEGRAM_502' });
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    expect(await adapter.chatHookInfo({ secret: '{}' })).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_NO_TOKEN' });
  });

  it('is built from random ids: two hooks never collide in a thousand draws', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newTelegramHookId()));
    expect(ids.size).toBe(1000);
  });
});

// Telegram Business mode (#3191): the shapes are the official page's (BusinessConnection, Message.business_connection_id, BusinessMessagesDeleted [O]); which
// side wrote a message is [live].
const CONN = 'AbC_dEf-123=';
const OWNER = 900;
const businessMessage = (over: Record<string, unknown> = {}, from: Record<string, unknown> = {}, field = 'business_message') => ({
  update_id: 7,
  [field]: {
    message_id: 8,
    business_connection_id: CONN,
    from: { id: 111, is_bot: false, first_name: 'An', last_name: 'Nguyễn', ...from },
    chat: { id: 111, first_name: 'An', last_name: 'Nguyễn', type: 'private' },
    date: DATE,
    text: 'Cho mình hỏi giá áo này',
    ...over,
  },
});
const AT = new Date(DATE * 1000).toISOString();

describe('the events of a business update', () => {
  it('reads a customer message of a business chat: its own thread beside the bot chat of the same id, a message id that names the chat, and a 24-hour window', () => {
    expect(telegramChatEvents(businessMessage())).toEqual([
      { kind: 'direct', threadId: `b:111:${CONN}`, messageId: `b:111:${CONN}:8`, direction: 'in', contact: { id: '111', name: 'An Nguyễn' }, text: 'Cho mình hỏi giá áo này', at: AT, replyWindowHours: 24 },
    ]);
    // The same chat id and message id in a bot chat is another thread and another message.
    const bot = telegramChatEvents(message({ message_id: 8 }))[0];
    expect(bot?.threadId).toBe('111');
    expect(bot?.messageId).toBe('111:8');
  });

  it('reads the account\'s own message as an outgoing one in the customer\'s thread, named by the chat\'s other party, with no reply window', () => {
    const own = businessMessage({ text: 'Dạ còn ạ' }, { id: OWNER, first_name: 'Chủ shop' });
    expect(telegramChatEvents(own)).toEqual([
      { kind: 'direct', threadId: `b:111:${CONN}`, messageId: `b:111:${CONN}:8`, direction: 'out', contact: { id: '111', name: 'An Nguyễn' }, text: 'Dạ còn ạ', at: AT },
    ]);
    // The bot's own reply sent for the account is the same: an echo of a message already stored, by its id.
    expect(telegramChatEvents(businessMessage({ text: 'Dạ còn ạ' }, { id: 4242, is_bot: true, first_name: 'Quán Phở bot' }))[0]).toMatchObject({ direction: 'out', messageId: `b:111:${CONN}:8` });
    // An attachment the account sent is named as sent, not as the customer's.
    expect(telegramChatEvents(businessMessage({ text: undefined, photo: [{ file_id: 'x' }] }, { id: OWNER }))[0]?.text).toBe('[Đã gửi ảnh]');
    expect(telegramChatEvents(businessMessage({ text: undefined, photo: [{ file_id: 'x' }] }))[0]?.text).toBe('[Khách gửi ảnh]');
  });

  it('reads an edit of a customer message as an edit, and ignores an edit of the account\'s own message', () => {
    expect(telegramChatEvents(businessMessage({ text: 'Giá áo này bao nhiêu' }, {}, 'edited_business_message'))).toEqual([
      { kind: 'direct', threadId: `b:111:${CONN}`, messageId: `b:111:${CONN}:8`, direction: 'in', contact: { id: '111', name: 'An Nguyễn' }, text: 'Giá áo này bao nhiêu', at: AT, edited: true, replyWindowHours: 24 },
    ]);
    expect(telegramChatEvents(businessMessage({}, { id: OWNER }, 'edited_business_message'))).toEqual([]);
  });

  it('reads deleted messages as removals, one for each id, dated so that an erased customer is not brought back', () => {
    const update = { update_id: 9, deleted_business_messages: { business_connection_id: CONN, chat: { id: 111, type: 'private', first_name: 'An' }, message_ids: [8, 9] } };
    expect(telegramChatEvents(update)).toEqual([
      { kind: 'direct', threadId: `b:111:${CONN}`, messageId: `b:111:${CONN}:8`, direction: 'in', contact: { id: '111' }, text: '', at: '2020-01-01T00:00:00.000Z', removed: true },
      { kind: 'direct', threadId: `b:111:${CONN}`, messageId: `b:111:${CONN}:9`, direction: 'in', contact: { id: '111' }, text: '', at: '2020-01-01T00:00:00.000Z', removed: true },
    ]);
  });

  it('gives nothing for a business message with no or a bad business connection id, a group, a bot customer, a service message or a bad deletion', () => {
    expect(telegramChatEvents(businessMessage({ business_connection_id: undefined }))).toEqual([]);
    expect(telegramChatEvents(businessMessage({ business_connection_id: 'has space' }))).toEqual([]);
    expect(telegramChatEvents(businessMessage({ business_connection_id: 'x'.repeat(101) }))).toEqual([]);
    expect(telegramChatEvents(businessMessage({ chat: { id: -100123, type: 'supergroup' } }))).toEqual([]);
    expect(telegramChatEvents(businessMessage({}, { is_bot: true }))).toEqual([]);
    expect(telegramChatEvents(businessMessage({ text: undefined, new_chat_members: [] }))).toEqual([]);
    expect(telegramChatEvents(businessMessage({ date: 3600 }))).toEqual([]);
    const gone = (over: Record<string, unknown>) => ({ update_id: 9, deleted_business_messages: { business_connection_id: CONN, chat: { id: 111, type: 'private' }, message_ids: [8], ...over } });
    expect(telegramChatEvents(gone({ business_connection_id: undefined }))).toEqual([]);
    expect(telegramChatEvents(gone({ chat: { id: -1, type: 'group' } }))).toEqual([]);
    expect(telegramChatEvents(gone({ message_ids: 'x' }))).toEqual([]);
    expect(telegramChatEvents(gone({ message_ids: [] }))).toEqual([]);
    // At most a thousand ids of one deletion are read (the core takes a thousand events a notice).
    expect(telegramChatEvents(gone({ message_ids: Array.from({ length: 150 }, (_, i) => i + 1) }))).toHaveLength(150);
    expect(telegramChatEvents(gone({ message_ids: Array.from({ length: 1500 }, (_, i) => i + 1) }))).toHaveLength(1000);
    // A message of a bot chat that names a business connection is not a bot chat's message.
    expect(telegramChatEvents(message({ business_connection_id: CONN }))).toEqual([]);
  });
});

describe('the business connection of an update is read with its events', () => {
  const hook = newTelegramHookId();
  const parse = (update: unknown) => parseTelegramChatNotice(wrapTelegramChatNotice(hook, Buffer.from(JSON.stringify(update), 'utf8')));

  it('names the connection of the events it gives, and none when it gives none', () => {
    expect(parse(businessMessage()).businessConnectionId).toBe(CONN);
    // An update with two business fields: the one with a good id is the one read, for the events and for the connection alike.
    const inner = (over: Record<string, unknown> = {}) => (businessMessage(over) as unknown as { business_message: Record<string, unknown> }).business_message;
    const mixed = { update_id: 12, business_message: { ...inner(), business_connection_id: 'has space' }, edited_business_message: { ...inner({ text: 'Đã sửa' }), business_connection_id: CONN } };
    const notice = parse(mixed);
    expect(notice.events.map((e) => e.text)).toEqual(['Đã sửa']);
    expect(notice.businessConnectionId).toBe(CONN);
    // An own-side edit gives no event, so no connection is named for it.
    expect(parse(businessMessage({}, { id: OWNER }, 'edited_business_message'))).toEqual({ accountId: hook, events: [] });
  });
});

describe('the state of a business connection', () => {
  const connection = (over: Record<string, unknown> = {}) => ({
    update_id: 11,
    business_connection: { id: CONN, user: { id: OWNER, first_name: 'Lan', last_name: 'Trần' }, user_chat_id: OWNER, date: DATE, rights: { can_reply: true }, is_enabled: true, ...over },
  });

  it('reads a connection: the account, whether it is on and whether the bot may reply', () => {
    expect(telegramBusinessState(connection())).toEqual({ id: CONN, userId: String(OWNER), name: 'Lan Trần', date: DATE, updateId: 11, canReply: true, enabled: true });
    expect(telegramBusinessState(connection({ rights: {}, is_enabled: false }))).toEqual({ id: CONN, userId: String(OWNER), name: 'Lan Trần', date: DATE, updateId: 11, canReply: false, enabled: false });
    // No `is_enabled` means off, never on; no rights means the bot may not reply; invalid or missing dates and update_ids are omitted.
    expect(telegramBusinessState(connection({ is_enabled: undefined, rights: undefined }))).toMatchObject({ enabled: false, canReply: false });
    expect(telegramBusinessState(connection({ date: undefined }))).not.toHaveProperty('date');
    expect(telegramBusinessState(connection({ date: -1 }))).not.toHaveProperty('date');
    expect(telegramBusinessState(connection({ date: 1.5 }))).not.toHaveProperty('date');
    expect(telegramBusinessState({ business_connection: connection().business_connection })).not.toHaveProperty('updateId');
    expect(telegramBusinessState({ update_id: -5, business_connection: connection().business_connection })).not.toHaveProperty('updateId');
  });

  it('is nothing for an update that is no whole connection', () => {
    expect(telegramBusinessState(connection({ id: undefined }))).toBeNull();
    expect(telegramBusinessState(connection({ id: 'has space' }))).toBeNull();
    expect(telegramBusinessState(connection({ user: undefined }))).toBeNull();
    expect(telegramBusinessState(connection({ user: { id: 'x' } }))).toBeNull();
    expect(telegramBusinessState(message())).toBeNull();
    expect(telegramBusinessState(null)).toBeNull();
    expect(telegramChatEvents(connection())).toEqual([]);
  });

  it('shows an account by its @username and takes out of its name what could pass for the screen\'s own words: control, bidirectional and zero-width characters, line breaks and @', () => {
    const named = (first: string, over: Record<string, unknown> = {}) => telegramBusinessState(connection({ user: { id: OWNER, first_name: first, ...over } }));
    expect(named('Lan', { username: 'lan_tran' })).toMatchObject({ name: 'Lan', username: 'lan_tran' });
    // A stranger with no @username who writes one into the name: the @ goes, and so does the line break that would start a line of its own.
    expect(named('Lan Trần (@lan_tran)')?.name).toBe('Lan Trần (lan_tran)');
    expect(named('Lan\u202eTrần\u200b\nCho phép\u0000')?.name).toBe('LanTrần Cho phép');
    expect(named('@@@')?.name).toBeUndefined();
    expect(named('x'.repeat(300))?.name).toHaveLength(100);
    // The cut is by characters: an emoji at the cut is whole or gone, never a lone half (jsonb refuses one), and the fullwidth @ goes like the plain one.
    const emoji = named(`${'x'.repeat(99)}😀😀`)?.name as string;
    expect(emoji.isWellFormed()).toBe(true);
    expect(Array.from(emoji)).toHaveLength(100);
    expect(named('Lan＠lan_tran')?.name).toBe('Lanlan_tran');
    expect(named('Lan\ud83dx')?.name).toBe('Lanx');
    // A customer's name is cut the same way.
    const customer = telegramChatEvents(message({}, { first_name: `${'y'.repeat(199)}😀`, last_name: undefined, username: undefined }))[0]?.contact.name as string;
    expect(customer.isWellFormed()).toBe(true);
    // A @username that is not a username (spaces, a length over 64) is not kept.
    expect(named('Lan', { username: 'has space' })).not.toHaveProperty('username');
    expect(named('Lan', { username: 'a'.repeat(65) })).not.toHaveProperty('username');
  });

  it('is carried by the notice beside the business connection of the events, and a bot chat\'s message carries neither', () => {
    const hook = newTelegramHookId();
    const parse = (update: unknown) => parseTelegramChatNotice(wrapTelegramChatNotice(hook, Buffer.from(JSON.stringify(update), 'utf8')));
    expect(parse(connection())).toEqual({ accountId: hook, events: [], businessState: { id: CONN, userId: String(OWNER), name: 'Lan Trần', date: DATE, updateId: 11, canReply: true, enabled: true } });
    const business = parse(businessMessage());
    expect(business.businessConnectionId).toBe(CONN);
    expect(business.events).toHaveLength(1);
    expect(business).not.toHaveProperty('businessState');
    expect(parse({ update_id: 3, deleted_business_messages: { business_connection_id: CONN, chat: { id: 111, type: 'private' }, message_ids: [1] } }).businessConnectionId).toBe(CONN);
    expect(parse(message())).toEqual({ accountId: hook, events: expect.any(Array) });
    expect(parse(message())).not.toHaveProperty('businessConnectionId');
  });
});

describe('a reply in a business chat', () => {
  const thread = `b:111:${CONN}`;

  it('sends with the business connection id to the customer\'s chat, and names the message as the thread and its id', async () => {
    const { calls, fetchImpl } = bot([ok({ message_id: 77 })]);
    const adapter = new TelegramConversations({ fetch: fetchImpl });
    expect(await adapter.reply(reply({ threadId: thread }))).toEqual({ kind: 'accepted', externalId: `${thread}:77` });
    expect(calls[0]).toMatchObject({ method: 'sendMessage', token: TOKEN, json: { chat_id: '111', business_connection_id: CONN, text: 'Dạ còn ạ, anh chị cần size nào?' } });
    expect(Object.keys(calls[0]?.json ?? {}).sort()).toEqual(['business_connection_id', 'chat_id', 'text']);
    expect(JSON.stringify(calls[0]?.json)).not.toMatch(/allow_paid_broadcast|parse_mode/);
  });

  it('makes the echo of the reply the same message id as the one stored from the call', async () => {
    const { fetchImpl } = bot([ok({ message_id: 8 })]);
    const adapter = new TelegramConversations({ fetch: fetchImpl });
    const sent = await adapter.reply(reply({ threadId: thread }));
    const echo = telegramChatEvents(businessMessage({ text: 'Dạ còn ạ, anh chị cần size nào?' }, { id: 4242, is_bot: true }))[0];
    expect(sent).toMatchObject({ kind: 'accepted', externalId: echo?.messageId });
  });

  it('keeps a business chat and a bot chat of the same id apart in the pacing, and refuses a thread it cannot read', async () => {
    const { calls, fetchImpl } = bot([ok({ message_id: 1 }), ok({ message_id: 2 })]);
    const slept: number[] = [];
    const adapter = new TelegramConversations({ fetch: fetchImpl, now: () => 1_000_000, sleep: async (ms) => void slept.push(ms) });
    await adapter.reply(reply({ threadId: thread }));
    await adapter.reply(reply({ threadId: '111' }));
    expect(slept).toEqual([]);
    expect(calls[1]?.json).not.toHaveProperty('business_connection_id');
    for (const bad of ['b:abc:x', 'b:111:', 'b:111:has space', `b:111:${'x'.repeat(101)}`, 'c:111:x']) {
      expect(await adapter.reply(reply({ threadId: bad }))).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'TELEGRAM_BAD_CHAT' });
    }
    expect(calls).toHaveLength(2);
  });

  it('maps a refused business connection to permission', async () => {
    const { fetchImpl } = bot([fail(400, 'Bad Request: BUSINESS_CONNECTION_INVALID'), fail(403, 'Forbidden: bot was blocked by the user')]);
    const adapter = new TelegramConversations({ fetch: fetchImpl, sleep: async () => undefined });
    expect(await adapter.reply(reply({ threadId: thread }))).toEqual({ kind: 'rejected', error: 'permission', code: 'TELEGRAM_BUSINESS_REFUSED' });
    expect(await adapter.reply(reply({ threadId: `b:112:${CONN}` }))).toMatchObject({ kind: 'rejected', error: 'permission', code: 'TELEGRAM_BOT_BLOCKED' });
  });
});

describe('what the webhook asks Telegram for', () => {
  it('lists the bot chat update and the four of Business mode, so none is left to the previous setting', () => {
    expect([...TELEGRAM_CHAT_UPDATES]).toEqual(['message', 'business_connection', 'business_message', 'edited_business_message', 'deleted_business_messages']);
  });
});

// Customers' photos as images (#3192): `Message.photo` is an array of PhotoSize (file_id, file_unique_id, width, height, file_size?) [O].
const size = (file_id: string, width: number, height: number, extra: Record<string, unknown> = {}) => ({ file_id, file_unique_id: `u-${file_id}`, width, height, ...extra });
const BIG_ID = 'AgACAgIAAxkBAAIBY2Vy_big-id_0123456789';
const SMALL_ID = 'AgACAgIAAxkBAAIBY2Vy_small-id_0123456789';
const photoMessage = (photo: unknown, over: Record<string, unknown> = {}) => message({ text: undefined, photo, ...over });

describe('a customer\'s photo', () => {
  it('is one image, named by the file id of the largest size, and says its caption alone (the placeholder when it has none)', () => {
    // Telegram lists the sizes smallest first; the pick is by pixels, so an unordered list gives the same.
    const sizes = [size(SMALL_ID, 90, 67, { file_size: 1200 }), size(BIG_ID, 1280, 960, { file_size: 180_000 }), size('mid-id', 320, 240)];
    const [event] = telegramChatEvents(photoMessage(sizes, { caption: 'Cái này' }));
    expect(event?.attachments).toEqual([{ kind: 'image', mediaRef: BIG_ID }]);
    expect(event?.text).toBe('Cái này');
    expect(telegramChatEvents(photoMessage(sizes))[0]?.text).toBe('[Khách gửi ảnh]');
    expect(telegramChatEvents(photoMessage([...sizes].reverse()))[0]?.attachments).toEqual([{ kind: 'image', mediaRef: BIG_ID }]);
  });

  it('takes the largest size that fits the cap, and none when no size reads as a photo: the line alone is kept', () => {
    const over = TELEGRAM_PHOTO_MAX_BYTES + 1;
    expect(telegramChatEvents(photoMessage([size(SMALL_ID, 90, 67), size(BIG_ID, 4000, 3000, { file_size: over })]))[0]?.attachments).toEqual([{ kind: 'image', mediaRef: SMALL_ID }]);
    for (const photo of [[], [size(BIG_ID, 4000, 3000, { file_size: over })], [size('has a space', 90, 67)], [size('x'.repeat(301), 90, 67)], [size(SMALL_ID, 0, 67)], [size(SMALL_ID, 90.5, 67)], [{ file_id: SMALL_ID }], ['x', null, 7], 'photo', { file_id: SMALL_ID }]) {
      const [event] = telegramChatEvents(photoMessage(photo, { caption: 'Cái này' }));
      expect(event?.attachments).toBeUndefined();
      expect(event?.text).toBe('Cái này\n[Khách gửi ảnh]');
    }
    // The same cap as the core's, which this package does not import.
    expect(TELEGRAM_PHOTO_MAX_BYTES).toBe(5 * 1024 * 1024);
  });

  it('reads at most twenty sizes and one image, and carries no address and no token', () => {
    const many = Array.from({ length: 30 }, (_, i) => size(`id-${i}`, 10 + i, 10 + i));
    const [event] = telegramChatEvents(photoMessage(many));
    // Sizes past the twentieth are not looked at (the largest of the first twenty is the 20th).
    expect(event?.attachments).toEqual([{ kind: 'image', mediaRef: 'id-19' }]);
    expect(JSON.stringify(event)).not.toMatch(/api\.telegram\.org|https?:|123456789:/);
  });

  it('is an image in a business chat too, from the customer only, and an edit brings none', () => {
    const sizes = [size(SMALL_ID, 90, 67), size(BIG_ID, 1280, 960)];
    const [mine] = telegramChatEvents(businessMessage({ text: undefined, photo: sizes }));
    expect(mine).toMatchObject({ threadId: `b:111:${CONN}`, direction: 'in', text: '[Khách gửi ảnh]', attachments: [{ kind: 'image', mediaRef: BIG_ID }] });
    // The account's own photo (the owner sending one in Telegram) is a placeholder of what was sent and is never fetched.
    const own = telegramChatEvents(businessMessage({ text: undefined, photo: sizes }, { id: OWNER }))[0];
    expect(own).toMatchObject({ direction: 'out', text: '[Đã gửi ảnh]' });
    expect(own?.attachments).toBeUndefined();
    // An edit of a customer's message (a new caption) changes the words, said the way the first arrival said them (the caption alone beside an image, no
    // placeholder line); the message keeps the images of its first arrival and the edit brings none.
    const edited = telegramChatEvents(businessMessage({ text: undefined, caption: 'Giá mới', photo: sizes }, {}, 'edited_business_message'))[0];
    expect(edited).toMatchObject({ edited: true, text: 'Giá mới' });
    expect(edited?.attachments).toBeUndefined();
    // The caption taken away leaves the placeholder, as a photo with no caption does on arrival.
    expect(telegramChatEvents(businessMessage({ text: undefined, photo: sizes }, {}, 'edited_business_message'))[0]).toMatchObject({ edited: true, text: '[Khách gửi ảnh]' });
    // An edit in a bot chat is not read at all (already so), photo or not.
    expect(telegramChatEvents({ update_id: 9, edited_message: photoMessage(sizes).message })).toEqual([]);
  });

  it('is in the notice the route parks, beside the placeholder and with the hook as the account', () => {
    const hook = newTelegramHookId();
    const notice = parseTelegramChatNotice(wrapTelegramChatNotice(hook, Buffer.from(JSON.stringify(photoMessage([size(BIG_ID, 1280, 960)])))));
    expect(notice.accountId).toBe(hook);
    expect(notice.events[0]?.attachments).toEqual([{ kind: 'image', mediaRef: BIG_ID }]);
  });
});

// The bytes of a photo by its file id: `getFile`, then the file's address, both through the guarded fetch the job hands over [O].
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
type Hit = { method: string; url: string; headers: Record<string, string>; body: string | null };
function fileServer(answers: Array<{ status?: number; body?: unknown; bytes?: Uint8Array } | Error>) {
  const hits: Hit[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    hits.push({ method: init?.method ?? 'GET', url: input, headers, body: typeof init?.body === 'string' ? init.body : null });
    const answer = answers.shift() ?? { status: 500, body: { ok: false, error_code: 500, description: 'no answer' } };
    if (answer instanceof Error) throw answer;
    return answer.bytes !== undefined ? new Response(answer.bytes as Uint8Array<ArrayBuffer>, { status: answer.status ?? 200 }) : new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { hits, fetchImpl };
}
const located = (file_path: unknown = 'photos/file_12.jpg', extra: Record<string, unknown> = {}) => ({ body: { ok: true, result: { file_id: BIG_ID, file_unique_id: 'u', file_path, ...extra } } });
const mediaInput = (fetchImpl: Fetch, over: Partial<ConversationMediaInput> = {}): ConversationMediaInput => ({ externalAccountId: '-1001234567890', secret: SECRET, mediaRef: BIG_ID, fetch: fetchImpl, maxBytes: 5 * 1024 * 1024, hosts: TELEGRAM_MEDIA_HOSTS, ...over });

describe('the bytes of a photo', () => {
  it('asks getFile for the path, then fetches the file from the Bot API host with the token in the path only, and returns the bytes', async () => {
    const { hits, fetchImpl } = fileServer([located(), { bytes: PNG }]);
    expect(await new TelegramConversations().media(mediaInput(fetchImpl))).toEqual({ kind: 'ok', bytes: PNG });
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ method: 'POST', url: `https://api.telegram.org/bot${TOKEN}/getFile` });
    expect(JSON.parse(hits[0]?.body ?? '{}')).toEqual({ file_id: BIG_ID });
    expect(hits[1]).toMatchObject({ method: 'GET', url: `https://api.telegram.org/file/bot${TOKEN}/photos/file_12.jpg` });
    // The token goes in the two paths, never in a header or a body.
    for (const hit of hits) {
      expect(JSON.stringify(hit.headers)).not.toContain('AAHdqTcv');
      expect(hit.body ?? '').not.toContain('AAHdqTcv');
    }
    // Only the Bot API's host is ever named.
    expect(new Set(hits.map((h) => new URL(h.url).hostname))).toEqual(new Set(['api.telegram.org']));
  });

  it('is the Bot API host and no other: the list is exactly that, and a list that does not name it sends nothing', async () => {
    expect([...TELEGRAM_MEDIA_HOSTS]).toEqual(['api.telegram.org']);
    for (const hosts of [[], ['fbsbx.com'], ['telegram.org.evil.test'], ['evil-api.telegram.org']]) {
      const { hits, fetchImpl } = fileServer([located(), { bytes: PNG }]);
      expect(await new TelegramConversations().media(mediaInput(fetchImpl, { hosts }))).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_HOST' });
      expect(hits).toHaveLength(0);
    }
  });

  it('refuses before any call: no token, a reference that is no file id', async () => {
    const { hits, fetchImpl } = fileServer([located(), { bytes: PNG }]);
    const adapter = new TelegramConversations();
    expect(await adapter.media(mediaInput(fetchImpl, { secret: '{"nothing":1}' }))).toEqual({ kind: 'failed', retry: false, code: 'NO_TELEGRAM_TOKEN' });
    for (const mediaRef of ['', 'a b', 'a/b', '../x', 'a?x=1', 'x'.repeat(301)]) {
      expect(await adapter.media(mediaInput(fetchImpl, { mediaRef }))).toEqual({ kind: 'failed', retry: false, code: 'BAD_MEDIA_REF' });
    }
    expect(hits).toHaveLength(0);
  });

  it('says why getFile failed in a code, and whether asking again may help', async () => {
    const run = async (answer: Parameters<typeof fileServer>[0][number]) => new TelegramConversations().media(mediaInput(fileServer([answer]).fetchImpl));
    // The bot's token was revoked, or the file id is unknown or past its life (a 400 "wrong file_id"): asking again will not change it.
    expect(await run(fail(401, 'Unauthorized'))).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' });
    expect(await run(fail(404, 'Not Found'))).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' });
    expect(await run(fail(400, 'Bad Request: wrong file_id or the file is temporarily unavailable'))).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_GONE' });
    // A busy Telegram or a dropped connection may answer next time.
    expect(await run(fail(429, 'Too Many Requests', { parameters: { retry_after: 3 } }))).toEqual({ kind: 'failed', retry: true, code: 'TG_MEDIA_BUSY' });
    expect(await run(fail(502, 'Bad Gateway'))).toEqual({ kind: 'failed', retry: true, code: 'TG_MEDIA_BUSY' });
    expect(await run(new Error('socket hang up'))).toEqual({ kind: 'failed', retry: true, code: 'TG_MEDIA_ERROR' });
    expect(await run(Object.assign(new Error('x'), { code: 'timeout' }))).toEqual({ kind: 'failed', retry: true, code: 'TG_MEDIA_ERROR' });
    expect(await run(fail(403, 'Forbidden'))).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_403' });
    // A file over what a bot may download is a size, not a missing file; a redirect on getFile is refused as an answer of its own; no result is no path.
    expect(await run(fail(400, 'Bad Request: file is too big'))).toEqual({ kind: 'failed', retry: false, code: 'BAD_SIZE' });
    expect(await run(fail(302, 'Found'))).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_302' });
    expect(await run({ body: { ok: true, result: null } })).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_PATH' });
  });

  it('refuses a declared size over the cap before the file is asked for, and a path that is not plain segments', async () => {
    const adapter = new TelegramConversations();
    const over = fileServer([located('photos/file_1.jpg', { file_size: 5 * 1024 * 1024 + 1 }), { bytes: PNG }]);
    expect(await adapter.media(mediaInput(over.fetchImpl))).toEqual({ kind: 'failed', retry: false, code: 'BAD_SIZE' });
    expect(over.hits).toHaveLength(1);
    // A file with no path field at all, as Telegram answers for one a bot may not download.
    const none = fileServer([{ body: { ok: true, result: { file_id: BIG_ID, file_unique_id: 'u' } } }, { bytes: PNG }]);
    expect(await adapter.media(mediaInput(none.fetchImpl))).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_PATH' });
    expect(none.hits).toHaveLength(1);
    // No path (a file Telegram will not serve to a bot), an absolute one (a self-hosted Bot API server answers with a local path), `..`, a query, a scheme.
    for (const path of [null, '', 7, '/var/lib/telegram-bot-api/photos/file_1.jpg', '../file_1.jpg', 'photos/../../x', 'photos//file_1.jpg', 'photos/file_1.jpg?x=1', 'https://evil.test/x', 'photos/file 1.jpg', 'photos/file_1.jpg#a', '.hidden/x', `photos/${'a'.repeat(200)}`]) {
      const one = fileServer([located(path), { bytes: PNG }]);
      expect(await adapter.media(mediaInput(one.fetchImpl))).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_PATH' });
      expect(one.hits).toHaveLength(1);
    }
  });

  it('maps the answer of the file call to a code, and refuses an empty or oversized body', async () => {
    const adapter = new TelegramConversations();
    const run = async (answer: Parameters<typeof fileServer>[0][number]) => adapter.media(mediaInput(fileServer([located(), answer]).fetchImpl));
    expect(await run({ status: 404, body: {} })).toEqual({ kind: 'failed', retry: false, code: 'HTTP_404' });
    expect(await run({ status: 302, body: {} })).toEqual({ kind: 'failed', retry: false, code: 'HTTP_302' });
    expect(await run({ status: 500, body: {} })).toEqual({ kind: 'failed', retry: true, code: 'HTTP_500' });
    expect(await run({ status: 429, body: {} })).toEqual({ kind: 'failed', retry: true, code: 'HTTP_429' });
    expect(await run({ bytes: new Uint8Array(0) })).toEqual({ kind: 'failed', retry: false, code: 'BAD_SIZE' });
    expect(await run({ bytes: new Uint8Array(5 * 1024 * 1024 + 1) })).toEqual({ kind: 'failed', retry: false, code: 'BAD_SIZE' });
    expect(await run(Object.assign(new Error('boom'), { code: 'dns' }))).toEqual({ kind: 'failed', retry: true, code: 'TG_MEDIA_FETCH' });
    expect(await run(Object.assign(new Error('boom'), { code: 'blocked_address' }))).toEqual({ kind: 'failed', retry: false, code: 'TG_MEDIA_FETCH' });
  });

  it('never puts the token, the file id or the path in a failure, whatever the failure', async () => {
    const adapter = new TelegramConversations();
    const answers: Array<Parameters<typeof fileServer>[0]> = [
      [fail(401, `Unauthorized ${TOKEN}`)],
      [fail(400, `wrong file_id ${BIG_ID}`)],
      [new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/getFile`)],
      [located(), new Error(`reset https://api.telegram.org/file/bot${TOKEN}/photos/file_12.jpg`)],
      [located(), { status: 500, body: { description: TOKEN } }],
      [located('photos/x y.jpg')],
      [located(), { bytes: new Uint8Array(0) }],
    ];
    for (const set of answers) {
      const result = await adapter.media(mediaInput(fileServer(set).fetchImpl));
      expect(result.kind).toBe('failed');
      const text = JSON.stringify(result);
      for (const secret of [TOKEN, '123456789:', 'AAHdqTcv', BIG_ID, 'photos/file_12', 'api.telegram.org']) expect(text).not.toContain(secret);
    }
  });
});

// Reading a Business connection back (#3224): `getBusinessConnection` answers the same object a `business_connection` update carries [O]; recorded answers only.
const LOOKED_UP = 'AbCd-123_xyz=';
const connectionAnswer = (over: Record<string, unknown> = {}) => ({
  body: { ok: true, result: { id: LOOKED_UP, user: { id: 900, first_name: 'Lan', last_name: 'Trần', username: 'lan_tran' }, user_chat_id: 900, date: DATE, rights: { can_reply: true }, is_enabled: true, ...over } },
});

describe('reading a business connection back', () => {
  const lookup = (answer: Parameters<typeof fileServer>[0][number], over: { secret?: string; businessConnectionId?: string } = {}) => {
    const server = fileServer([answer]);
    return new TelegramConversations({ fetch: server.fetchImpl }).businessConnection({ secret: over.secret ?? SECRET, businessConnectionId: over.businessConnectionId ?? LOOKED_UP }).then((result) => ({ result, hits: server.hits }));
  };

  it('asks getBusinessConnection with the id, through the Bot API host, the token in the path only, and reads the answer as the update would be read', async () => {
    const { result, hits } = await lookup(connectionAnswer());
    expect(result).toEqual({ kind: 'ok', state: { id: LOOKED_UP, userId: '900', name: 'Lan Trần', username: 'lan_tran', date: DATE, canReply: true, enabled: true } });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ method: 'POST', url: `https://api.telegram.org/bot${TOKEN}/getBusinessConnection` });
    expect(JSON.parse(hits[0]?.body ?? '{}')).toEqual({ business_connection_id: LOOKED_UP });
    expect(JSON.stringify(hits[0]?.headers)).not.toContain('AAHdqTcv');
    // The same state as the update's reader gives for the same object.
    const state = telegramBusinessState({ business_connection: (connectionAnswer().body as { result: unknown }).result });
    expect(result).toEqual({ kind: 'ok', state });
  });

  it('reports a connection that is off as state (enabled false), and one that cannot reply as one that cannot', async () => {
    expect(await lookup(connectionAnswer({ is_enabled: false })).then((r) => r.result)).toMatchObject({ kind: 'ok', state: { enabled: false } });
    expect(await lookup(connectionAnswer({ is_enabled: undefined })).then((r) => r.result)).toMatchObject({ kind: 'ok', state: { enabled: false } });
    expect(await lookup(connectionAnswer({ rights: {} })).then((r) => r.result)).toMatchObject({ kind: 'ok', state: { enabled: true, canReply: false } });
  });

  it('refuses an answer that is not the connection asked for, or not a connection at all, with a short code', async () => {
    expect((await lookup(connectionAnswer({ id: 'OtherConnection-1' }))).result).toEqual({ kind: 'failed', retry: false, code: 'TG_BUSINESS_MISMATCH' });
    expect((await lookup({ body: { ok: true, result: null } })).result).toEqual({ kind: 'failed', retry: false, code: 'TG_BUSINESS_SHAPE' });
    expect((await lookup({ body: { ok: true, result: { id: LOOKED_UP } } })).result).toEqual({ kind: 'failed', retry: false, code: 'TG_BUSINESS_SHAPE' });
  });

  it('maps Telegram\'s refusals to codes: a revoked token, an unknown connection, a busy Telegram, a dropped connection', async () => {
    const code = async (answer: Parameters<typeof fileServer>[0][number]) => (await lookup(answer)).result;
    expect(await code(fail(401, 'Unauthorized'))).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' });
    expect(await code(fail(404, 'Not Found'))).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' });
    expect(await code(fail(400, 'Bad Request: business connection not found'))).toEqual({ kind: 'failed', retry: false, code: 'TG_BUSINESS_UNKNOWN' });
    expect(await code(fail(429, 'Too Many Requests', { parameters: { retry_after: 3 } }))).toEqual({ kind: 'failed', retry: true, code: 'TELEGRAM_429' });
    expect(await code(fail(502, 'Bad Gateway'))).toEqual({ kind: 'failed', retry: true, code: 'TELEGRAM_502' });
    expect(await code(new Error('socket hang up'))).toEqual({ kind: 'failed', retry: true, code: 'NETWORK' });
  });

  it('refuses before any call: no token, an id that is no connection id', async () => {
    const none = await lookup(connectionAnswer(), { secret: '{"nothing":1}' });
    expect(none.result).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_NO_TOKEN' });
    expect(none.hits).toHaveLength(0);
    for (const businessConnectionId of ['', 'has space', 'x'.repeat(101), 'tab\there']) {
      const bad = await lookup(connectionAnswer(), { businessConnectionId });
      expect(bad.result).toEqual({ kind: 'failed', retry: false, code: 'TG_BUSINESS_ID' });
      expect(bad.hits).toHaveLength(0);
    }
  });

  it('never puts the token, the id or Telegram\'s words in a failure', async () => {
    const answers: Array<Parameters<typeof fileServer>[0][number]> = [
      fail(401, `Unauthorized ${TOKEN}`),
      fail(400, `business connection ${LOOKED_UP} not found`),
      fail(500, `boom ${TOKEN}`),
      new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/getBusinessConnection`),
      connectionAnswer({ id: `${LOOKED_UP}-other` }),
    ];
    for (const answer of answers) {
      const { result } = await lookup(answer);
      expect(result.kind).toBe('failed');
      const text = JSON.stringify(result);
      for (const secret of [TOKEN, '123456789:', 'AAHdqTcv', LOOKED_UP, 'api.telegram.org', 'not found', 'Unauthorized']) expect(text).not.toContain(secret);
    }
  });
});

describe('TelegramConversations.profile (#11991)', () => {
  const photosAnswer = (sizes: Array<Record<string, unknown>>) => ({
    body: { ok: true, result: { total_count: sizes.length > 0 ? 1 : 0, photos: sizes.length > 0 ? [sizes] : [] } },
  });

  it('picks the smallest suitable profile photo (>=64px within byte cap) and downloads bounded bytes via getFile without leaking the token', async () => {
    const { hits, fetchImpl } = fileServer([
      photosAnswer([
        { file_id: 'tiny_32', width: 32, height: 32, file_size: 800 },
        { file_id: 'large_640', width: 640, height: 640, file_size: 40_000 },
        { file_id: 'med_160', width: 160, height: 160, file_size: 6_500 },
        { file_id: 'huge_1280', width: 1280, height: 1280, file_size: 200_000 },
      ]),
      located('photos/profile_160.jpg', { file_size: 6_500 }),
      { bytes: PNG },
    ]);
    const result = await new TelegramConversations({ fetch: fetchImpl }).profile({
      externalAccountId: '-1001234567890',
      secret: SECRET,
      contactId: '555666777',
      avatarMaxBytes: 98_304,
    });
    expect(result).toEqual({ kind: 'ok', displayName: null, avatarBytes: PNG });
    expect(hits).toHaveLength(3);
    expect(hits[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/getUserProfilePhotos`);
    expect(JSON.parse(hits[0]?.body ?? '{}')).toEqual({ user_id: 555666777, limit: 1 });
    expect(hits[1]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/getFile`);
    expect(JSON.parse(hits[1]?.body ?? '{}')).toEqual({ file_id: 'med_160' });
    expect(hits[2]?.url).toBe(`https://api.telegram.org/file/bot${TOKEN}/photos/profile_160.jpg`);
  });

  it('degrades silently when user has no photos, privacy blocks 400/403, path is invalid, or body exceeds cap; maps token and transient failures', async () => {
    const run = (answers: Parameters<typeof fileServer>[0], contactId = '555666777', avatarMaxBytes = 98_304) => {
      const server = fileServer(answers);
      return new TelegramConversations({ fetch: server.fetchImpl }).profile({
        externalAccountId: '-1001234567890',
        secret: SECRET,
        contactId,
        avatarMaxBytes,
      });
    };

    expect(await run([], 'commenter:bad')).toEqual({ kind: 'ok', displayName: null });
    expect(await run([photosAnswer([])])).toEqual({ kind: 'ok', displayName: null });
    expect(await run([fail(400, 'Bad Request: user not found')])).toEqual({ kind: 'ok', displayName: null });
    expect(await run([fail(403, 'Forbidden: bot was blocked by the user')])).toEqual({ kind: 'ok', displayName: null });
    expect(await run([photosAnswer([{ file_id: 'med_160', width: 160, height: 160, file_size: 100 }]), located('../etc/passwd')])).toEqual({
      kind: 'ok',
      displayName: null,
    });
    expect(
      await run(
        [photosAnswer([{ file_id: 'med_160', width: 160, height: 160, file_size: 10 }]), located('photos/p.jpg'), { bytes: new Uint8Array(64) }],
        '555666777',
        32,
      ),
    ).toEqual({ kind: 'ok', displayName: null });

    const refused = await run([fail(401, `Unauthorized ${TOKEN}`)]);
    expect(refused).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' });
    expect(JSON.stringify(refused)).not.toContain(TOKEN);

    // Revoked token on the /file download step also maps to TELEGRAM_TOKEN_REFUSED (never silently stamped).
    expect(
      await run([photosAnswer([{ file_id: 'med_160', width: 160, height: 160, file_size: 100 }]), located('photos/p.jpg'), { status: 401, body: {} }]),
    ).toEqual({ kind: 'failed', retry: false, code: 'TELEGRAM_TOKEN_REFUSED' });

    // Custom fileFetch is used for the file download and EgressError too_large degrades silently.
    const apiServer = fileServer([photosAnswer([{ file_id: 'med_160', width: 160, height: 160, file_size: 100 }]), located('photos/p.jpg')]);
    let fileFetchCalled = 0;
    const tooLargeRes = await new TelegramConversations({ fetch: apiServer.fetchImpl }).profile({
      externalAccountId: '-1001234567890',
      secret: SECRET,
      contactId: '555666777',
      avatarMaxBytes: 98_286,
      fileFetch: async () => {
        fileFetchCalled += 1;
        throw Object.assign(new Error('too large'), { code: 'too_large' });
      },
    });
    expect(fileFetchCalled).toBe(1);
    expect(tooLargeRes).toEqual({ kind: 'ok', displayName: null });

    expect(await run([fail(429, 'Too Many Requests')])).toEqual({ kind: 'failed', retry: true, code: 'TELEGRAM_429' });
    expect(await run([fail(502, 'Bad Gateway')])).toEqual({ kind: 'failed', retry: true, code: 'TELEGRAM_502' });
    expect(await run([new Error(`network ${TOKEN}`)])).toEqual({ kind: 'failed', retry: true, code: 'NETWORK' });
  });
});

describe('outbound multi-part media replies (#13889)', () => {
  const multipartBot = (answers: Array<Error | { status?: number; body: unknown }>): Fetch => {
    return async () => {
      const answer = answers.shift() ?? { status: 500, body: { ok: false, error_code: 500, description: 'no answer' } };
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
    };
  };
  const photo = (name: string) => ({ kind: 'image' as const, contentType: 'image/png', fileName: name, bytes: new Uint8Array([1, 2, 3]) });

  it('maps unknown timeout/5xx on part 1 of a multi-part reply to TELEGRAM_PARTIAL_MEDIA when externalIds is empty', async () => {
    const timeoutAdapter = new TelegramConversations({ fetch: multipartBot([new Error('timeout')]), sleep: async () => undefined });
    expect(await timeoutAdapter.reply(reply({ attachments: [photo('1.png'), photo('2.png')] }))).toEqual({
      kind: 'unknown',
      code: 'TELEGRAM_PARTIAL_MEDIA',
    });

    const serverErrAdapter = new TelegramConversations({ fetch: multipartBot([fail(502, 'Bad Gateway')]), sleep: async () => undefined });
    expect(await serverErrAdapter.reply(reply({ attachments: [photo('1.png'), photo('2.png')] }))).toEqual({
      kind: 'unknown',
      code: 'TELEGRAM_PARTIAL_MEDIA',
    });

    // Long text (> 1024 chars) + 1 attachment sends text as a separate sendMessage first.
    const longText = 'a'.repeat(1025);
    const longTextTimeout = new TelegramConversations({ fetch: multipartBot([new Error('timeout')]), sleep: async () => undefined });
    expect(await longTextTimeout.reply(reply({ text: longText, attachments: [photo('1.png')] }))).toEqual({
      kind: 'unknown',
      code: 'TELEGRAM_PARTIAL_MEDIA',
    });
    const longText5xx = new TelegramConversations({ fetch: multipartBot([fail(502, 'Bad Gateway')]), sleep: async () => undefined });
    expect(await longText5xx.reply(reply({ text: longText, attachments: [photo('1.png')] }))).toEqual({
      kind: 'unknown',
      code: 'TELEGRAM_PARTIAL_MEDIA',
    });

    // Missing message_id on part 1 of a multi-part reply is also ambiguous across parts.
    const noIdMulti = new TelegramConversations({ fetch: multipartBot([ok({})]), sleep: async () => undefined });
    expect(await noIdMulti.reply(reply({ attachments: [photo('1.png'), photo('2.png')] }))).toEqual({
      kind: 'unknown',
      code: 'TELEGRAM_PARTIAL_MEDIA',
    });
  });

  it('preserves NETWORK and TELEGRAM_NO_MESSAGE_ID on single-attachment replies, definite rejection on part 1, and externalIds on part 2 failure', async () => {
    const singleAdapter = new TelegramConversations({ fetch: multipartBot([new Error('timeout')]), sleep: async () => undefined });
    expect(await singleAdapter.reply(reply({ attachments: [photo('only.png')] }))).toEqual({
      kind: 'unknown',
      code: 'NETWORK',
    });

    const singleNoId = new TelegramConversations({ fetch: multipartBot([ok({})]), sleep: async () => undefined });
    expect(await singleNoId.reply(reply({ attachments: [photo('only.png')] }))).toEqual({
      kind: 'unknown',
      code: 'TELEGRAM_NO_MESSAGE_ID',
    });

    const rejectedAdapter = new TelegramConversations({ fetch: multipartBot([fail(403, 'Forbidden: bot was blocked by the user')]), sleep: async () => undefined });
    expect(await rejectedAdapter.reply(reply({ attachments: [photo('1.png'), photo('2.png')] }))).toEqual({
      kind: 'rejected',
      error: 'permission',
      code: 'TELEGRAM_BOT_BLOCKED',
    });

    const part2Adapter = new TelegramConversations({ fetch: multipartBot([ok({ message_id: 77 }), new Error('socket hang up')]), sleep: async () => undefined });
    expect(await part2Adapter.reply(reply({ threadId: '111', attachments: [photo('1.png'), photo('2.png')] }))).toEqual({
      kind: 'unknown',
      code: 'TELEGRAM_PARTIAL_MEDIA',
      externalIds: ['111:77'],
    });
  });
});
