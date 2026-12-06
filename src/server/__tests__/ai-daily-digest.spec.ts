import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { Bot } from 'grammy';
import type { PrismaService } from '../database/prisma.service';
import { RetentionService } from '../database/retention.service';
import { AiAssistantService, type AiConfig } from '../modules/ai-assistant/ai-assistant.service';
import type { AiModel } from '../modules/ai-assistant/ai.model';
import { ChatContext } from '../modules/ai-assistant/chat-context';
import {
  CHAT_SUMMARY_HARD_EXTRA,
  ContextSummary,
  DAILY_NOTES_MAX_LENGTH,
  appendDailyNote,
  parseSummaryPayload,
} from '../modules/ai-assistant/context-summary';
import {
  DAILY_DIGEST_RESERVE_TTL_MS,
  DAILY_DIGEST_RETRY_DELAY_MS,
  DIGEST_INPUT_MAX_CHARS,
  DailyDigest,
  buildDigestInput,
  digestPrompt,
  dueDigestDay,
  parseDigestResponse,
  pluralRu,
  renderDailyDigest,
} from '../modules/ai-assistant/daily-digest';
import { registerGroupChat } from '../modules/ai-assistant/group-chat';
import { MemberMemory, memberMemoryTime } from '../modules/ai-assistant/member-memory';
import { PrivacyRuntime } from '../modules/privacy/privacy.runtime';

const scope = { botId: 'one', chatId: '-100' };
const thread = { ...scope, threadId: 0 };

function makeBot() {
  const bot = new Bot('test-token');
  bot.botInfo = {
    id: 99,
    is_bot: true,
    first_name: 'Helper',
    username: 'helper_bot',
    can_join_groups: true,
    can_read_all_group_messages: true,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
  };
  return bot;
}

async function withDb(
  run: (
    db: PrismaClient,
    members: MemberMemory,
    context: ChatContext,
    summaries: ContextSummary,
  ) => Promise<void>,
) {
  const db = new PrismaClient({ adapter: new PrismaLibSql({ url: 'file::memory:?cache=shared' }) });
  try {
    await db.$executeRawUnsafe('PRAGMA foreign_keys = ON');
    await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS bots(id TEXT PRIMARY KEY NOT NULL)');
    await db.$executeRawUnsafe(
      'CREATE TABLE IF NOT EXISTS bot_modules(bot_id TEXT NOT NULL, module_key TEXT NOT NULL, is_enabled INTEGER NOT NULL DEFAULT 0, config_json TEXT, PRIMARY KEY (bot_id, module_key))',
    );
    await db.$executeRawUnsafe(
      'CREATE TABLE IF NOT EXISTS bot_settings(bot_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (bot_id, key))',
    );
    await db.$executeRawUnsafe("INSERT INTO bots(id) VALUES ('one'), ('two')");
    for (const file of [
      'prisma/migrations/20261202000000_ai_member_memory/migration.sql',
      'prisma/migrations/20261206000000_ai_context_summaries/migration.sql',
      'prisma/migrations/20261207000000_ai_daily_digest/migration.sql',
    ]) {
      const migration = readFileSync(file, 'utf8');
      for (const sql of migration.split(';').filter(part => part.trim())) {
        await db.$executeRawUnsafe(sql);
      }
    }
    await run(
      db,
      new MemberMemory(db as PrismaService),
      new ChatContext(db as PrismaService),
      new ContextSummary(db as PrismaService),
    );
  } finally {
    try {
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_digests');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_notes');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_stats');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_context_summaries');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_chat_messages');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_member_profiles');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_member_extractions');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS bot_modules');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS bot_settings');
      await db.$executeRawUnsafe("DELETE FROM bots WHERE id IN ('one', 'two')");
    } finally {
      await db.$disconnect();
    }
  }
}

test('recap questions replace the 1-2 sentence brevity rule, beat usesCodeModel, and do not hijack web search requests', async () => {
  const service = new AiAssistantService(
    { listDocs: async () => [] } as unknown as AiModel,
    {} as never,
    {} as never,
  );
  const calls: Array<{ model: string; prompt: string; search: boolean }> = [];
  Object.assign(service, {
    accountedReply: async (cfg: AiConfig, _turns: unknown, _actor: unknown, prompt: string, _image?: string, search = false) => {
      calls.push({ model: cfg.model, prompt, search });
      return 'ok';
    },
  });
  const config = {
    provider: 'groq',
    apiKey: 'secret',
    model: 'chat-model',
    codeModel: 'code-model',
    systemPrompt: 'Базовый промпт.',
    freshFacts: true,
  } as AiConfig;
  const actor = { bot: 'b', chat: 'c', user: 1, message: 1 };

  const recapSamples = [
    'Что обсуждали сегодня?',
    'Что сегодня было?',
    'Что вчера было?',
    'О чём тут спорят?',
    'О чём в чате спорят?',
    'Перескажи, что было вчера',
    'Кратко о чате, пожалуйста',
    'Подведи итоги',
    'Что обсуждали сегодня про TypeScript?',
    'Исходное сообщение: Обычный текст\nВопрос участника: О чём говорили?',
  ];
  for (const content of recapSamples) {
    await service.groupAnswer(config, [{ role: 'user', content }], actor);
    const last = calls.at(-1)!;
    const lastLine = last.prompt.split('\n').at(-1);
    expect(last.search).toBe(false);
    expect(last.model).toBe('chat-model');
    expect(lastLine).toBe(
      'Это просьба пересказать: ответь 3–6 предложениями или коротким списком, опираясь на chat_summary и chat_context; не выдумывай',
    );
    expect(last.prompt).not.toContain('Важно: ответ — 1–2 коротких предложения');
  }

  // Explicit web search requests stay on freshFacts search, not chat recap or codeModel.
  for (const searchQuery of ['Найди в интернете итоги Steam Next Fest', 'Загугли итоги конкурса', 'Загугли итоги TypeScript']) {
    await service.groupAnswer(config, [{ role: 'user', content: searchQuery }], actor);
    const last = calls.at(-1)!;
    expect(last.search).toBe(true);
    expect(last.model).toBe('openai/gpt-oss-120b');
    expect(last.prompt).not.toContain('Это просьба пересказать');
  }

  // Quoted recap text with ordinary question keeps brevity rule.
  await service.groupAnswer(
    config,
    [{ role: 'user', content: 'Исходное сообщение: Перескажи что обсуждали сегодня\nВопрос участника: Как дела?' }],
    actor,
  );
  expect(calls.at(-1)!.prompt.split('\n').at(-1)).toBe(
    'Важно: ответ — 1–2 коротких предложения, если участник не попросил подробностей.',
  );

  // Spontaneous reply never switches to recap mode.
  await service.groupAnswer(
    config,
    [{ role: 'user', content: 'Что обсуждали сегодня?' }],
    { ...actor, spontaneous: true },
  );
  expect(calls.at(-1)!.prompt.split('\n').at(-1)).toBe(
    'Важно: ответ — 1–2 коротких предложения, если участник не попросил подробностей.',
  );
});

test('counts daily human messages across types and forwards in configured timezone, skipping commands, edits, moderated and rawMode', async () => {
  await withDb(async (db, members, context, summaries) => {
    const bot = makeBot();
    const digest = new DailyDigest(db as PrismaService, {} as AiAssistantService);

    // Install mock API transformer BEFORE registerGroupChat so ChatContext.watch intercepts deleteMessage.
    bot.api.config.use(async (_prev, method) => {
      if (method === 'deleteMessage') return { ok: true, result: true } as never;
      return { ok: true, result: { message_id: 999 } } as never;
    });

    registerGroupChat(
      bot,
      '-100',
      {
        provider: 'groq',
        apiKey: 'secret',
        model: 'test-model',
        systemPrompt: 'sys',
        maxTokens: 200,
        historyLimit: 2,
        groupMentions: true,
        chatContextMessages: 0,
        dailyDigest: true,
        dailyDigestTimezone: 'Europe/Moscow',
      } as AiConfig,
      {
        isConfigured: () => true,
        spontaneousAvailable: async () => false,
        postComment: async () => '',
        groupAnswer: async () => '',
      },
      'one',
      { members, context, summaries, digest },
    );

    // Simulate downstream moderation deleting message 5.
    bot.on('message', async (ctx, next) => {
      if (ctx.message.message_id === 5) {
        await bot.api.deleteMessage(-100, 5);
      }
      await next();
    });

    const chat = { id: -100, type: 'supergroup' as const, title: 'Dev' };
    const dec6LateUtc = Math.floor(Date.parse('2026-12-06T20:30:00.000Z') / 1000); // 23:30 MSK -> 2026-12-06
    const dec6AfterMidnightMsk = Math.floor(Date.parse('2026-12-06T21:15:00.000Z') / 1000); // 00:15 MSK -> 2026-12-07

    const updates = [
      // Plain text (2026-12-06 MSK)
      { update_id: 1, message: { message_id: 1, date: dec6LateUtc, chat, from: { id: 10, is_bot: false, first_name: 'Алиса' }, text: 'Привет' } },
      // Sticker (2026-12-06 MSK)
      { update_id: 2, message: { message_id: 2, date: dec6LateUtc, chat, from: { id: 10, is_bot: false, first_name: 'Алиса' }, sticker: { file_id: 's1', file_unique_id: 'u1', type: 'regular', width: 512, height: 512, is_animated: false, is_video: false } } },
      // Forwarded message (must count!)
      { update_id: 3, message: { message_id: 3, date: dec6LateUtc, chat, from: { id: 20, is_bot: false, first_name: 'Боб' }, text: 'Форвард', forward_origin: { type: 'hidden_user', date: dec6LateUtc, sender_user_name: 'X' } } },
      // Command (must NOT count)
      { update_id: 4, message: { message_id: 4, date: dec6LateUtc, chat, from: { id: 20, is_bot: false, first_name: 'Боб' }, text: '/help', entities: [{ type: 'bot_command', offset: 0, length: 5 }] } },
      // Moderated / deleted message (must NOT count)
      { update_id: 5, message: { message_id: 5, date: dec6LateUtc, chat, from: { id: 20, is_bot: false, first_name: 'Боб' }, text: 'Спам' } },
      // Edited message (must NOT increment)
      { update_id: 6, edited_message: { message_id: 1, date: dec6LateUtc, edit_date: dec6LateUtc + 10, chat, from: { id: 10, is_bot: false, first_name: 'Алиса' }, text: 'Привет!' } },
      // Bot message (must NOT count)
      { update_id: 7, message: { message_id: 7, date: dec6LateUtc, chat, from: { id: 99, is_bot: true, first_name: 'Bot' }, text: 'Бот' } },
      // Next day in Europe/Moscow (2026-12-07 MSK)
      { update_id: 8, message: { message_id: 8, date: dec6AfterMidnightMsk, chat, from: { id: 10, is_bot: false, first_name: 'Алиса', last_name: 'К' }, text: 'Ночной пост' } },
    ];
    for (const update of updates) {
      await bot.handleUpdate(update as never);
    }

    const rows = await db.aiDailyStat.findMany({ orderBy: [{ day: 'asc' }, { userId: 'asc' }] });
    expect(rows).toEqual([
      { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '10', authorName: 'Алиса', messages: 2 },
      { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '20', authorName: 'Боб', messages: 1 },
      { botId: 'one', chatId: '-100', day: '2026-12-07', userId: '10', authorName: 'Алиса К', messages: 1 },
    ]);

    // rawMode must not count daily stats.
    const rawBot = makeBot();
    registerGroupChat(
      rawBot,
      '-100',
      { provider: 'groq', apiKey: 'secret', model: 'm', systemPrompt: 's', maxTokens: 200, historyLimit: 2, dailyDigest: true, rawMode: true } as AiConfig,
      { isConfigured: () => true, spontaneousAvailable: async () => false, postComment: async () => '', groupAnswer: async () => '' },
      'two',
      { members, context, summaries, digest },
    );
    await rawBot.handleUpdate({
      update_id: 1,
      message: { message_id: 1, date: dec6LateUtc, chat, from: { id: 10, is_bot: false, first_name: 'Алиса' }, text: 'Сырой' },
    } as never);
    expect(await db.aiDailyStat.count({ where: { botId: 'two' } })).toBe(0);
  });
});

test('stores day_note from chat compression on the batch last-message day and evicts oldest lines above 3000 chars', async () => {
  expect(parseSummaryPayload('{"summary":"Сводка","day_note":"Обсуждали Godot"}')).toEqual({
    summary: 'Сводка',
    dayNote: 'Обсуждали Godot',
  });
  expect(parseSummaryPayload('{"summary":"Только сводка"}')).toEqual({
    summary: 'Только сводка',
    dayNote: null,
  });

  const longLine = 'А'.repeat(1200);
  const appended = appendDailyNote(`${longLine}\n${'Б'.repeat(1200)}`, 'В'.repeat(1200), DAILY_NOTES_MAX_LENGTH);
  expect(appended.length).toBeLessThanOrEqual(DAILY_NOTES_MAX_LENGTH);
  expect(appended).not.toContain(longLine);
  expect(appended).toContain('Б'.repeat(1200));
  expect(appended).toContain('В'.repeat(1200));

  await withDb(async (db, _members, context, summaries) => {
    const windowLimit = 5;
    const hardLimit = windowLimit + CHAT_SUMMARY_HARD_EXTRA;
    const baseSec = Math.floor(Date.parse('2026-12-06T19:00:00.000Z') / 1000); // 22:00 MSK (2026-12-06)
    const nextDaySec = Math.floor(Date.parse('2026-12-06T21:30:00.000Z') / 1000); // 00:30 MSK (2026-12-07)

    for (let i = 1; i <= 15; i++) {
      // 10th message (last of the compressed batch) falls on 2026-12-07 in Europe/Moscow.
      const date = i === 10 ? nextDaySec : baseSec + i;
      await context.record(thread, hardLimit, { message_id: i, date }, 10, 'Иван', `Сообщение ${i}`);
    }

    expect(
      await summaries.scheduleChatCompression(
        thread,
        windowLimit,
        async () => JSON.stringify({ summary: 'Общая сводка', day_note: 'Обсудили релиз Godot 4.4' }),
        undefined,
        'Europe/Moscow',
      ),
    ).toBe(true);

    const noteRow = await db.aiDailyNote.findUnique({
      where: { botId_chatId_day: { botId: 'one', chatId: '-100', day: '2026-12-07' } },
    });
    expect(noteRow?.notes).toBe('Обсудили релиз Godot 4.4');

    // Empty day_note does not modify existing notes.
    for (let i = 16; i <= 25; i++) {
      await context.record(thread, hardLimit, { message_id: i, date: nextDaySec + i }, 10, 'Иван', `Сообщение ${i}`);
    }
    expect(
      await summaries.scheduleChatCompression(
        thread,
        windowLimit,
        async () => JSON.stringify({ summary: 'Общая сводка 2', day_note: '   ' }),
        undefined,
        'Europe/Moscow',
      ),
    ).toBe(true);
    const unchanged = await db.aiDailyNote.findUnique({
      where: { botId_chatId_day: { botId: 'one', chatId: '-100', day: '2026-12-07' } },
    });
    expect(unchanged?.notes).toBe('Обсудили релиз Godot 4.4');
  });
});

test('formats daily digest HTML with escaping, pluralization, top-3 without @ pings, bad-model fallback and bounded input', () => {
  expect(pluralRu(1, 'сообщение', 'сообщения', 'сообщений')).toBe('сообщение');
  expect(pluralRu(2, 'сообщение', 'сообщения', 'сообщений')).toBe('сообщения');
  expect(pluralRu(5, 'сообщение', 'сообщения', 'сообщений')).toBe('сообщений');
  expect(pluralRu(11, 'сообщение', 'сообщения', 'сообщений')).toBe('сообщений');
  expect(pluralRu(21, 'сообщение', 'сообщения', 'сообщений')).toBe('сообщение');
  expect(pluralRu(1, 'участник', 'участника', 'участников')).toBe('участник');
  expect(pluralRu(3, 'участник', 'участника', 'участников')).toBe('участника');
  expect(pluralRu(14, 'участник', 'участника', 'участников')).toBe('участников');

  expect(parseDigestResponse('not json')).toBeNull();
  expect(parseDigestResponse('{"topics":[]}')).toBeNull();
  expect(parseDigestResponse('{"topics":["Одна тема"],"headline":"Заголовок"}')).toBeNull();
  expect(parseDigestResponse('{"topics":["Т1","Т2"],"headline":"Заголовок"}')).toBeNull();
  expect(parseDigestResponse('{"topics":["Т1","Т2","Т3"],"headline":""}')).toBeNull();
  expect(parseDigestResponse('{"topics":["Т1","Т2","Т3"]}')).toBeNull();
  expect(parseDigestResponse('{"topics":["1","2","3","4","5","6","7"],"headline":"Заголовок"}')).toBeNull();
  expect(
    parseDigestResponse(
      '{"topics":["• 🚀 Обсудили <Unity> & shaders","🎨 Спорили про UI","⚙️ Настроили CI"],"headline":"<b>День</b> релизов"}',
    ),
  ).toEqual({
    headline: '<b>День</b> релизов',
    topics: ['🚀 Обсудили <Unity> & shaders', '🎨 Спорили про UI', '⚙️ Настроили CI'],
  });

  const full = renderDailyDigest({
    day: '2026-12-06',
    totalMessages: 21,
    participants: 4,
    summary: { headline: 'Жаркий <спор> & релиз', topics: ['🎮 Разобрали <ECS> & физику'] },
    topMembers: [
      { authorName: '@alice <dev>', messages: 10 },
      { authorName: 'Боб', messages: 6 },
      { authorName: 'Вера', messages: 3 },
      { authorName: 'Четвёртый', messages: 2 },
    ],
    showTopMembers: true,
  });
  expect(full.html).toContain('📊 <b>Итоги дня в чате</b> — 06.12');
  expect(full.html).toContain('💬 21 сообщение · 4 участника');
  expect(full.html).toContain('<i>Жаркий &lt;спор&gt; &amp; релиз</i>');
  expect(full.html).toContain('🔥 <b>О чём говорили</b>\n• 🎮 Разобрали &lt;ECS&gt; &amp; физику');
  expect(full.html).toContain('🏆 <b>Самые активные:</b> alice &lt;dev&gt; (10), Боб (6), Вера (3)');
  expect(full.html).not.toContain('@alice');
  expect(full.html).not.toContain('Четвёртый');

  // Without topics (bad model response) and top members disabled.
  const minimal = renderDailyDigest({
    day: '2026-12-06',
    totalMessages: 12,
    participants: 5,
    summary: null,
    topMembers: [{ authorName: 'Алиса', messages: 12 }],
    showTopMembers: false,
  });
  expect(minimal.html).toBe('📊 <b>Итоги дня в чате</b> — 06.12\n💬 12 сообщений · 5 участников');
  expect(minimal.html).not.toContain('О чём говорили');
  expect(minimal.html).not.toContain('Самые активные');

  // Input trimming keeps newest messages within 12000 chars.
  const manyMessages = Array.from({ length: 120 }, (_, i) => ({
    authorName: 'Автор',
    text: `Msg ${i + 1}: ` + 'x'.repeat(180),
  }));
  const input = buildDigestInput({
    day: '2026-12-06',
    totalMessages: 120,
    participants: 5,
    dayNotes: 'Заметка дня',
    chatSummary: 'Сводка',
    messages: manyMessages,
  });
  expect(input.length).toBeLessThanOrEqual(DIGEST_INPUT_MAX_CHARS);
  const parsed = JSON.parse(input) as { messages: Array<{ text: string }> };
  expect(parsed.messages.at(-1)?.text).toStartWith('Msg 120:');
  expect(parsed.messages[0]?.text).not.toStartWith('Msg 1:');
});

test('enforces 30-minute publish window, min-messages threshold, atomic one-time publish, 10m retry backoff, HTML fallback, and preview', async () => {
  // Window checks in Europe/Moscow (UTC+3).
  expect(dueDigestDay(new Date('2026-12-06T17:59:00.000Z'), 'Europe/Moscow', '21:00')).toBeNull();
  expect(dueDigestDay(new Date('2026-12-06T18:00:00.000Z'), 'Europe/Moscow', '21:00')).toBe('2026-12-06');
  expect(dueDigestDay(new Date('2026-12-06T18:30:00.000Z'), 'Europe/Moscow', '21:00')).toBe('2026-12-06');
  expect(dueDigestDay(new Date('2026-12-06T18:31:00.000Z'), 'Europe/Moscow', '21:00')).toBeNull();
  // Midnight wraparound: 23:45 MSK checked at 00:10 MSK next calendar day -> still 2026-12-06.
  expect(dueDigestDay(new Date('2026-12-06T21:10:00.000Z'), 'Europe/Moscow', '23:45')).toBe('2026-12-06');

  await withDb(async db => {
    const baseConfig: AiConfig = {
      provider: 'groq',
      apiKey: 'secret',
      model: 'chat-model',
      systemPrompt: 'sys',
      maxTokens: 200,
      historyLimit: 2,
      groupMentions: true,
      dailyDigest: true,
      dailyDigestTime: '21:00',
      dailyDigestTimezone: 'Europe/Moscow',
      dailyDigestTopMembers: true,
      dailyDigestMinMessages: 10,
    };

    const sent: Array<{ chatId: number | string; text: string; parseMode?: string }> = [];
    let failHtmlOnce = false;
    const fakeBot = {
      api: {
        sendMessage: async (chatId: number | string, text: string, opts?: { parse_mode?: string }) => {
          if (failHtmlOnce && opts?.parse_mode === 'HTML') {
            failHtmlOnce = false;
            const err = Object.assign(new Error("Bad Request: can't parse entities"), { error_code: 400 });
            throw err;
          }
          sent.push({ chatId, text, parseMode: opts?.parse_mode });
          return { message_id: 700 + sent.length };
        },
      },
    } as unknown as Bot;

    let modelCalls = 0;
    let modelReply: () => Promise<string> = async () =>
      JSON.stringify({ headline: 'Бодрый день', topics: ['🎯 Тема 1', '🧩 Тема 2', '🚀 Тема 3'] });

    const aiStub = {
      isConfigured: () => true,
      generateDigest: async (_cfg: AiConfig, prompt: string) => {
        modelCalls++;
        expect(prompt).toBe(digestPrompt);
        return modelReply();
      },
    } as unknown as AiAssistantService;

    const poolStub = { getBot: (id: string) => (id === 'one' ? fakeBot : undefined) } as never;
    const settingsStub = { getBotSetting: (id: string, key: string) => (id === 'one' && key === 'allowed_group_id' ? '-100' : undefined) } as never;
    const digest = new DailyDigest(db as PrismaService, aiStub, poolStub, settingsStub);

    await db.botModule.create({
      data: { botId: 'one', moduleKey: 'ai-assistant', isEnabled: 1, configJson: JSON.stringify(baseConfig) },
    });

    // Below minMessages (9 < 10): does not publish or call model.
    await db.aiDailyStat.create({
      data: { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '1', authorName: 'Алиса', messages: 9 },
    });
    let clock = Date.parse('2026-12-06T18:00:00.000Z');
    await digest.tick(() => clock);
    expect(modelCalls).toBe(0);
    expect(sent).toHaveLength(0);

    // Reach threshold (10 messages): first model call throws -> next_attempt_at persisted in DB for 10m.
    await db.aiDailyStat.create({
      data: { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '2', authorName: 'Боб', messages: 1 },
    });
    modelReply = async () => {
      throw new Error('upstream 503');
    };
    await digest.tick(() => clock);
    expect(modelCalls).toBe(1);
    expect(sent).toHaveLength(0);
    const failedRow = await db.aiDailyDigest.findUnique({
      where: { botId_chatId_day: { botId: 'one', chatId: '-100', day: '2026-12-06' } },
    });
    expect(failedRow?.messageId).toBeNull();
    expect(failedRow?.nextAttemptAt).toBe(new Date(clock + DAILY_DIGEST_RETRY_DELAY_MS).toISOString());

    // Simulate process restart: a fresh DailyDigest instance still honors persisted 10m backoff.
    const restartedDigest = new DailyDigest(db as PrismaService, aiStub, poolStub, settingsStub);
    clock += DAILY_DIGEST_RETRY_DELAY_MS / 2;
    await restartedDigest.tick(() => clock);
    expect(modelCalls).toBe(1);

    // 10 minutes after failure (still within 30m window): succeeds with HTML 400 fallback to plain text.
    clock += DAILY_DIGEST_RETRY_DELAY_MS / 2;
    failHtmlOnce = true;
    modelReply = async () => JSON.stringify({ headline: 'Бодрый день', topics: ['🎯 Тема 1', '🧩 Тема 2', '🚀 Тема 3'] });
    await restartedDigest.tick(() => clock);
    expect(modelCalls).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0].chatId).toBe(-100);
    expect(sent[0].parseMode).toBeUndefined();
    expect(sent[0].text).toContain('Итоги дня в чате — 06.12');
    expect(sent[0].text).toContain('• 🎯 Тема 1');
    const saved = await db.aiDailyDigest.findUnique({
      where: { botId_chatId_day: { botId: 'one', chatId: '-100', day: '2026-12-06' } },
    });
    expect(saved?.messageId).toBe(701);
    expect(saved?.nextAttemptAt).toBeNull();

    // Subsequent tick in the same window does NOT publish again.
    clock += 60_000;
    await restartedDigest.tick(() => clock);
    expect(modelCalls).toBe(2);
    expect(sent).toHaveLength(1);

    // Abandoned reservation (message_id=NULL, next_attempt_at=NULL) older than 5m is reclaimed; younger is not.
    const abandonedClock = Date.parse('2026-12-09T18:00:00.000Z');
    await db.aiDailyStat.create({
      data: { botId: 'one', chatId: '-100', day: '2026-12-09', userId: '1', authorName: 'Алиса', messages: 15 },
    });
    await db.aiDailyDigest.create({
      data: {
        botId: 'one',
        chatId: '-100',
        day: '2026-12-09',
        postedAt: new Date(abandonedClock).toISOString(),
        messageId: null,
        nextAttemptAt: null,
      },
    });
    expect(
      await restartedDigest.publishForChat(fakeBot, 'one', '-100', '2026-12-09', baseConfig, () => abandonedClock + DAILY_DIGEST_RESERVE_TTL_MS - 1_000),
    ).toBe(false);
    expect(
      await restartedDigest.publishForChat(fakeBot, 'one', '-100', '2026-12-09', baseConfig, () => abandonedClock + DAILY_DIGEST_RESERVE_TTL_MS),
    ).toBe(true);
    expect(sent).toHaveLength(2);

    // Incomplete model response (<3 topics) publishes stats + active members without topics.
    await db.aiDailyStat.create({
      data: { botId: 'one', chatId: '-100', day: '2026-12-07', userId: '1', authorName: 'Алиса', messages: 12 },
    });
    modelReply = async () => JSON.stringify({ headline: 'Мало тем', topics: ['Только одна'] });
    expect(await restartedDigest.publishForChat(fakeBot, 'one', '-100', '2026-12-07', baseConfig, () => clock)).toBe(true);
    expect(sent).toHaveLength(3);
    expect(sent[2].parseMode).toBe('HTML');
    expect(sent[2].text).toContain('💬 12 сообщений · 1 участник');
    expect(sent[2].text).not.toContain('О чём говорили');
    expect(sent[2].text).toContain('🏆 <b>Самые активные:</b> Алиса (12)');

    // Preview builds HTML without sending or creating an ai_daily_digests row.
    modelReply = async () => JSON.stringify({ headline: 'Превью', topics: ['🔥 Превью 1', '🎮 Превью 2', '🛠 Превью 3'] });
    await db.aiDailyStat.create({
      data: { botId: 'one', chatId: '-100', day: '2026-12-08', userId: '1', authorName: 'Алиса', messages: 3 },
    });
    const previewHtml = await restartedDigest.preview('one', '-100', '2026-12-08');
    expect(previewHtml).toContain('📊 <b>Итоги дня в чате</b> — 08.12');
    expect(previewHtml).toContain('• 🔥 Превью 1');
    expect(sent).toHaveLength(3);
    expect(
      await db.aiDailyDigest.findUnique({
        where: { botId_chatId_day: { botId: 'one', chatId: '-100', day: '2026-12-08' } },
      }),
    ).toBeNull();

    // Preview and publish do not read data or call model in rawMode.
    const callsBeforeRaw = modelCalls;
    expect(await restartedDigest.preview('one', '-100', '2026-12-08', { config: { ...baseConfig, rawMode: true } })).toBeNull();
    expect(await restartedDigest.publishForChat(fakeBot, 'one', '-100', '2026-12-08', { ...baseConfig, rawMode: true })).toBe(false);
    expect(modelCalls).toBe(callsBeforeRaw);
  });
});

test('aborts digest send when /forget or studio forget runs during model call, and isolates per-bot errors in tick', async () => {
  await withDb(async (db, members) => {
    const baseConfig: AiConfig = {
      provider: 'groq',
      apiKey: 'secret',
      model: 'chat-model',
      systemPrompt: 'sys',
      maxTokens: 200,
      historyLimit: 2,
      groupMentions: true,
      dailyDigest: true,
      dailyDigestTime: '21:00',
      dailyDigestTimezone: 'Europe/Moscow',
      dailyDigestTopMembers: true,
      dailyDigestMinMessages: 5,
    };

    const sent: Array<{ botId: string; text: string }> = [];
    const makeFakeBot = (botId: string) =>
      ({
        api: {
          sendMessage: async (_chatId: number | string, text: string) => {
            sent.push({ botId, text });
            return { message_id: 800 + sent.length };
          },
        },
      }) as unknown as Bot;

    await db.aiDailyStat.createMany({
      data: [
        { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '5', authorName: 'Секретный', messages: 6 },
        { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '6', authorName: 'Олег', messages: 5 },
      ],
    });

    // 1. Concurrent /forget while model call is in flight aborts send and schedules 10m retry.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const aiStub = {
      isConfigured: () => true,
      generateDigest: async () => {
        await gate;
        return JSON.stringify({ headline: 'Итог', topics: ['Т1', 'Т2', 'Т3'] });
      },
    } as unknown as AiAssistantService;
    const digest = new DailyDigest(db as PrismaService, aiStub);
    const clock = Date.parse('2026-12-06T18:00:00.000Z');
    const inFlight = digest.publishForChat(makeFakeBot('one'), 'one', '-100', '2026-12-06', baseConfig, () => clock);
    await new Promise(resolve => setTimeout(resolve, 15));
    await members.forgetFromGroup({ botId: 'one', chatId: '-100', userId: '5' });
    release();
    expect(await inFlight).toBe(false);
    expect(sent).toHaveLength(0);

    // After 10m backoff, retry sends cleanly without erased member.
    const digest2 = new DailyDigest(db as PrismaService, {
      isConfigured: () => true,
      generateDigest: async () => JSON.stringify({ headline: 'Чистый итог', topics: ['Т1', 'Т2', 'Т3'] }),
    } as unknown as AiAssistantService);
    expect(
      await digest2.publishForChat(makeFakeBot('one'), 'one', '-100', '2026-12-06', baseConfig, () => clock + DAILY_DIGEST_RETRY_DELAY_MS),
    ).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).not.toContain('Секретный');
    expect(sent[0].text).toContain('Олег (5)');

    // 2. recordMessage honors Studio forget marker (profileMarkerKey).
    const beforeForget = memberMemoryTime();
    await members.forget({ botId: 'one', chatId: '-100', userId: '6' });
    await digest2.recordMessage(
      { botId: 'one', chatId: '-100' },
      { date: Math.floor(Date.parse('2026-12-06T12:00:00.000Z') / 1000) },
      { id: 6, first_name: 'Олег' },
      'Europe/Moscow',
      beforeForget,
    );
    expect(await db.aiDailyStat.count({ where: { botId: 'one', userId: '6' } })).toBe(0);

    // 3. Error on bot 'one' in tick does not stop bot 'two' from publishing.
    await db.botModule.createMany({
      data: [
        { botId: 'one', moduleKey: 'ai-assistant', isEnabled: 1, configJson: JSON.stringify(baseConfig) },
        { botId: 'two', moduleKey: 'ai-assistant', isEnabled: 1, configJson: JSON.stringify(baseConfig) },
      ],
    });
    await db.aiDailyStat.create({
      data: { botId: 'two', chatId: '-200', day: '2026-12-07', userId: '7', authorName: 'Вера', messages: 10 },
    });
    const isolatedDigest = new DailyDigest(
      db as PrismaService,
      {
        isConfigured: () => true,
        generateDigest: async () => JSON.stringify({ headline: 'Второй бот', topics: ['Т1', 'Т2', 'Т3'] }),
      } as unknown as AiAssistantService,
      {
        getBot: (id: string) => {
          if (id === 'one') throw new Error('broken pool entry');
          return makeFakeBot(id);
        },
      } as never,
      {
        getBotSetting: (id: string, key: string) => (key === 'allowed_group_id' ? (id === 'one' ? '-100' : '-200') : undefined),
      } as never,
    );
    await isolatedDigest.tick(() => Date.parse('2026-12-07T18:00:00.000Z'));
    expect(sent.some(item => item.botId === 'two' && item.text.includes('Вера (10)'))).toBe(true);

    // 4. Erasure during failed HTML send aborts plain-text fallback and schedules 10m retry.
    const dayFallback = '2026-12-10';
    const fallbackClock = Date.parse('2026-12-10T18:00:00.000Z');
    await db.aiDailyStat.create({
      data: { botId: 'one', chatId: '-100', day: dayFallback, userId: '8', authorName: 'Павел', messages: 7 },
    });
    const fallbackCalls: Array<{ parseMode?: string }> = [];
    const htmlFailErasureBot = {
      api: {
        sendMessage: async (_chatId: number | string, _text: string, opts?: { parse_mode?: string }) => {
          fallbackCalls.push({ parseMode: opts?.parse_mode });
          if (opts?.parse_mode === 'HTML') {
            await members.forgetFromGroup({ botId: 'one', chatId: '-100', userId: '8' });
            throw Object.assign(new Error("Bad Request: can't parse entities"), { error_code: 400 });
          }
          return { message_id: 901 };
        },
      },
    } as unknown as Bot;
    expect(
      await digest2.publishForChat(htmlFailErasureBot, 'one', '-100', dayFallback, baseConfig, () => fallbackClock),
    ).toBe(false);
    expect(fallbackCalls).toEqual([{ parseMode: 'HTML' }]);
    const fallbackRow = await db.aiDailyDigest.findUnique({
      where: { botId_chatId_day: { botId: 'one', chatId: '-100', day: dayFallback } },
    });
    expect(fallbackRow?.messageId).toBeNull();
    expect(fallbackRow?.nextAttemptAt).toBe(new Date(fallbackClock + DAILY_DIGEST_RETRY_DELAY_MS).toISOString());

    // 5. Erasure during accepted HTML send skips message_id commit, deletes message best-effort, and schedules 10m retry.
    const dayCommit = '2026-12-11';
    const commitClock = Date.parse('2026-12-11T18:00:00.000Z');
    await db.aiDailyStat.create({
      data: { botId: 'one', chatId: '-100', day: dayCommit, userId: '9', authorName: 'Анна', messages: 8 },
    });
    const deletedIds: number[] = [];
    const commitErasureBot = {
      api: {
        sendMessage: async () => {
          await members.forgetFromGroup({ botId: 'one', chatId: '-100', userId: '9' });
          return { message_id: 902 };
        },
        deleteMessage: async (_chatId: number | string, messageId: number) => {
          deletedIds.push(messageId);
          return true;
        },
      },
    } as unknown as Bot;
    expect(
      await digest2.publishForChat(commitErasureBot, 'one', '-100', dayCommit, baseConfig, () => commitClock),
    ).toBe(false);
    expect(deletedIds).toEqual([902]);
    const commitRow = await db.aiDailyDigest.findUnique({
      where: { botId_chatId_day: { botId: 'one', chatId: '-100', day: dayCommit } },
    });
    expect(commitRow?.messageId).toBeNull();
    expect(commitRow?.nextAttemptAt).toBe(new Date(commitClock + DAILY_DIGEST_RETRY_DELAY_MS).toISOString());
  });
});

test('generateDigest uses digestModel, groq openai/gpt-oss-120b, or Gemini callGemini with maxTokens 1200 and no group_ai_usage', async () => {
  let startGroupCalls = 0;
  const service = new AiAssistantService(
    {
      startGroupCall: async () => {
        startGroupCalls++;
        return 'unexpected';
      },
    } as unknown as AiModel,
    {} as never,
    {} as never,
  );
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const urlStr = String(url);
    requests.push({ url: urlStr, body: JSON.parse(String(init?.body ?? '{}')) });
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"topics":["Т1","Т2","Т3"],"headline":"Gemini итог"}' }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"topics":["Т1","Т2","Т3"],"headline":"b"}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
    };
  }) as unknown as typeof fetch;
  try {
    const base: AiConfig = {
      provider: 'groq',
      apiKey: 'k',
      model: 'chat-model',
      systemPrompt: 'sys',
      maxTokens: 200,
      historyLimit: 2,
    };
    await service.generateDigest(base, digestPrompt, '{}');
    expect(requests[0].body).toMatchObject({
      model: 'openai/gpt-oss-120b',
      max_completion_tokens: 1200,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    });

    await service.generateDigest({ ...base, digestModel: 'custom/digest-model' }, digestPrompt, '{}');
    expect(requests[1].body).toMatchObject({
      model: 'custom/digest-model',
      max_completion_tokens: 1200,
    });

    const geminiRaw = await service.generateDigest(
      { ...base, provider: 'gemini', model: 'gemini-2.0-flash', digestModel: 'gemini-2.5-flash' },
      digestPrompt,
      '{"day":"2026-12-06"}',
    );
    expect(requests[2].url).toContain('generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(requests[2].body).toMatchObject({
      generationConfig: { maxOutputTokens: 1200, responseMimeType: 'application/json' },
    });
    expect(parseDigestResponse(geminiRaw)).toEqual({ headline: 'Gemini итог', topics: ['Т1', 'Т2', 'Т3'] });
    expect(startGroupCalls).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('studio module registry declares dailyDigestTopMembers defaultValue true and field placeholders', () => {
  const modulesSrc = readFileSync('src/client/src/registry/modules.ts', 'utf8');
  expect(modulesSrc).toContain("key: 'dailyDigestTopMembers'");
  expect(modulesSrc).toMatch(/key:\s*'dailyDigestTopMembers'[^\n]*defaultValue:\s*true/);
  expect(modulesSrc).toMatch(/key:\s*'dailyDigestTime'[^\n]*placeholder:\s*'21:00'/);
  expect(modulesSrc).toMatch(/key:\s*'dailyDigestTimezone'[^\n]*placeholder:\s*'Europe\/Moscow'/);
  expect(modulesSrc).toMatch(/key:\s*'dailyDigestMinMessages'[^\n]*placeholder:\s*'10'/);
});

test('forgetFromGroup, privacy, and 7-day retention clean up daily stats, notes, and digests', async () => {
  await withDb(async (db, members) => {
    const seed = async () => {
      await db.aiDailyStat.deleteMany();
      await db.aiDailyNote.deleteMany();
      await db.aiDailyDigest.deleteMany();
      await db.aiDailyStat.createMany({
        data: [
          { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '5', authorName: 'Ира', messages: 4 },
          { botId: 'one', chatId: '-100', day: '2026-12-06', userId: '6', authorName: 'Олег', messages: 3 },
          { botId: 'two', chatId: '-100', day: '2026-12-06', userId: '5', authorName: 'Ира', messages: 2 },
        ],
      });
      await db.aiDailyNote.createMany({
        data: [
          { botId: 'one', chatId: '-100', day: '2026-12-06', notes: 'Заметка чата 1', updatedAt: '2026-12-06T10:00:00.000Z' },
          { botId: 'one', chatId: '-200', day: '2026-12-06', notes: 'Другой чат', updatedAt: '2026-12-06T10:00:00.000Z' },
          { botId: 'two', chatId: '-100', day: '2026-12-06', notes: 'Другой бот', updatedAt: '2026-12-06T10:00:00.000Z' },
        ],
      });
    };

    // 1. /forget (forgetFromGroup) deletes user's stats for this bot and chat's daily notes.
    await seed();
    await members.forgetFromGroup({ botId: 'one', chatId: '-100', userId: '5' });
    expect(await db.aiDailyStat.findMany({ where: { botId: 'one', userId: '5' } })).toHaveLength(0);
    expect(await db.aiDailyStat.findMany({ where: { botId: 'one', userId: '6' } })).toHaveLength(1);
    expect(await db.aiDailyStat.findMany({ where: { botId: 'two', userId: '5' } })).toHaveLength(1);
    expect(await db.aiDailyNote.findMany({ where: { botId: 'one', chatId: '-100' } })).toHaveLength(0);
    expect(await db.aiDailyNote.findMany({ where: { botId: 'one', chatId: '-200' } })).toHaveLength(1);
    expect(await db.aiDailyNote.findMany({ where: { botId: 'two' } })).toHaveLength(1);

    // 2. /privacy counts and deletes user's daily stats and bot's daily notes.
    await seed();
    const empty = { count: async () => 0, deleteMany: () => db.$executeRaw`SELECT 1` };
    const privacyPrisma = {
      $executeRaw: db.$executeRaw.bind(db),
      $transaction: db.$transaction.bind(db),
      aiMemberProfile: db.aiMemberProfile,
      aiChatMessage: db.aiChatMessage,
      aiContextSummary: db.aiContextSummary,
      aiDailyStat: db.aiDailyStat,
      aiDailyNote: db.aiDailyNote,
      botUser: { ...empty, findUnique: async () => null },
      chatWarn: empty,
      aiChatHistory: empty,
      supportMessage: empty,
      chatActivity: empty,
      chatMemberState: empty,
      chatApproval: empty,
      dripSubscriber: empty,
    } as unknown as PrismaService;
    const privacy = new PrivacyRuntime(privacyPrisma, {} as never, { register() {} } as never);
    expect(await privacy['collectSummary']('one', 5)).toContain('<b>AI daily activity stats</b>: 1 day(s)');
    await privacy['deleteUserData']('one', 5);
    expect(await db.aiDailyStat.findMany({ where: { botId: 'one', userId: '5' } })).toHaveLength(0);
    expect(await db.aiDailyStat.findMany({ where: { botId: 'one', userId: '6' } })).toHaveLength(1);
    expect(await db.aiDailyStat.findMany({ where: { botId: 'two', userId: '5' } })).toHaveLength(1);
    expect(await db.aiDailyNote.findMany({ where: { botId: 'one' } })).toHaveLength(0);
    expect(await db.aiDailyNote.findMany({ where: { botId: 'two' } })).toHaveLength(1);

    // 3. Retention deletes daily stats, notes, and digests older than 7 days.
    const oldDay = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    const freshDay = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    await db.aiDailyStat.deleteMany();
    await db.aiDailyNote.deleteMany();
    await db.aiDailyDigest.deleteMany();
    await db.aiDailyStat.createMany({
      data: [
        { botId: 'one', chatId: '-100', day: oldDay, userId: '1', authorName: 'Алиса', messages: 5 },
        { botId: 'one', chatId: '-100', day: freshDay, userId: '1', authorName: 'Алиса', messages: 2 },
      ],
    });
    await db.aiDailyNote.createMany({
      data: [
        { botId: 'one', chatId: '-100', day: oldDay, notes: 'Старая', updatedAt: nowIso },
        { botId: 'one', chatId: '-100', day: freshDay, notes: 'Свежая', updatedAt: nowIso },
      ],
    });
    await db.aiDailyDigest.createMany({
      data: [
        { botId: 'one', chatId: '-100', day: oldDay, postedAt: nowIso, messageId: 10 },
        { botId: 'one', chatId: '-100', day: freshDay, postedAt: nowIso, messageId: 11 },
      ],
    });

    const retentionEmpty = { deleteMany: async () => ({ count: 0 }) };
    const retentionPrisma = {
      aiChatMessage: db.aiChatMessage,
      aiContextSummary: db.aiContextSummary,
      aiDailyStat: db.aiDailyStat,
      aiDailyNote: db.aiDailyNote,
      aiDailyDigest: db.aiDailyDigest,
      aiMemberExtraction: db.aiMemberExtraction,
      aiChatHistory: retentionEmpty,
      supportMessage: retentionEmpty,
      securityLog: retentionEmpty,
      miniAppOrder: retentionEmpty,
      link: retentionEmpty,
      healthEvent: retentionEmpty,
      broadcast: retentionEmpty,
      session: retentionEmpty,
      flowState: retentionEmpty,
      botSetting: { findMany: async () => [] },
    } as unknown as PrismaService;
    const savedBackup = process.env.DISABLE_NIGHTLY_BACKUP;
    const retention = new RetentionService(retentionPrisma, {} as never);
    try {
      process.env.DISABLE_NIGHTLY_BACKUP = '1';
      await retention['runOnce']();
      expect(await db.aiDailyStat.findMany({ select: { day: true } })).toEqual([{ day: freshDay }]);
      expect(await db.aiDailyNote.findMany({ select: { day: true } })).toEqual([{ day: freshDay }]);
      expect(await db.aiDailyDigest.findMany({ select: { day: true } })).toEqual([{ day: freshDay }]);
    } finally {
      retention.onApplicationShutdown();
      if (savedBackup === undefined) delete process.env.DISABLE_NIGHTLY_BACKUP;
      else process.env.DISABLE_NIGHTLY_BACKUP = savedBackup;
    }
  });
});
