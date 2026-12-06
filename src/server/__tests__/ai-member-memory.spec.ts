import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { Bot } from 'grammy';
import type { PrismaService } from '../database/prisma.service';
import type { AiAssistantService, AiConfig } from '../modules/ai-assistant/ai-assistant.service';
import { AiAssistantController } from '../modules/ai-assistant/ai-assistant.controller';
import { ChatContext, boundedChatContext, chatContextLimit } from '../modules/ai-assistant/chat-context';
import { GameMemory } from '../modules/ai-assistant/game-memory';
import { registerGroupChat } from '../modules/ai-assistant/group-chat';
import { MemberMemory, boundedMemberProfile, extractionMemberKey, memberMemoryTime, parseProfileChanges, parseProfileRequest } from '../modules/ai-assistant/member-memory';

const scope = { botId: 'fixture', chatId: '-100' };
const key = { ...scope, userId: '5' };
const thread = { ...scope, threadId: 0 };
const identity = { displayName: 'Ирина Волкова', username: 'volk' };
const unchanged = '{"address_as":null,"add":[],"remove":[],"forget_all":false}';

function extract(
  members: MemberMemory,
  key: Parameters<MemberMemory['schedule']>[0],
  identity: Parameters<MemberMemory['schedule']>[1],
  text: string,
  call: Parameters<MemberMemory['schedule']>[5],
  addressed = false,
) {
  const job = members.schedule(key, identity, text, addressed, memberMemoryTime(), call);
  job?.release();
  return job?.done;
}

async function withGameDirectory(run: (directory: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'ai-history-erasure-'));
  const originalDir = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  try {
    await run(directory);
  } finally {
    if (originalDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDir;
    rmSync(directory, { recursive: true, force: true });
  }
}

async function withMemory(run: (db: PrismaClient, members: MemberMemory, context: ChatContext) => Promise<void>) {
  const db = new PrismaClient({ adapter: new PrismaLibSql({ url: 'file::memory:?cache=shared' }) });
  try {
    await db.$executeRawUnsafe('PRAGMA foreign_keys = ON');
    await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS bots(id TEXT PRIMARY KEY NOT NULL)');
    await db.$executeRawUnsafe("INSERT INTO bots(id) VALUES ('fixture'), ('other')");
    const migration = readFileSync('prisma/migrations/20261202000000_ai_member_memory/migration.sql', 'utf8');
    for (const sql of migration.split(';').filter(part => part.trim())) await db.$executeRawUnsafe(sql);
    const summaryMigration = readFileSync('prisma/migrations/20261206000000_ai_context_summaries/migration.sql', 'utf8');
    for (const sql of summaryMigration.split(';').filter(part => part.trim())) await db.$executeRawUnsafe(sql);
    const digestMigration = readFileSync('prisma/migrations/20261207000000_ai_daily_digest/migration.sql', 'utf8');
    for (const sql of digestMigration.split(';').filter(part => part.trim())) await db.$executeRawUnsafe(sql);
    await run(db, new MemberMemory(db as PrismaService), new ChatContext(db as PrismaService));
  } finally {
    try {
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_digests');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_notes');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_stats');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_context_summaries');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_chat_messages');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_member_profiles');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_member_extractions');
      await db.$executeRawUnsafe("DELETE FROM bots WHERE id IN ('fixture', 'other')");
    } finally {
      await db.$disconnect();
    }
  }
}

test('validates extractor JSON and parses explicit Russian profile requests', () => {
  expect(parseProfileChanges(unchanged)).toEqual({ address_as: null, add: [], remove: [], forget_all: false });
  for (const invalid of ['{', 'null', '{}', unchanged.replace('[]', '[1]'), unchanged.replace('"remove":[]', '"remove":[0]')]) {
    expect(parseProfileChanges(invalid)).toBeNull();
  }
  expect(parseProfileRequest(', называй меня «Сир»')).toEqual({ addressAs: 'Сир' });
  expect(parseProfileRequest('Обращайся ко мне как ' + 'о'.repeat(45))).toEqual({ addressAs: 'о'.repeat(40) });
  expect(parseProfileRequest('называй меня Сир\nНовая строка')).toBeNull();
  expect(parseProfileRequest('забудь всё обо мне!')).toEqual({ forget: true });
  expect(parseProfileRequest('забудь, где я живу')).toBeNull();
});

test('applies extractor changes, throttles ordinary messages and filters returned facts', async () => {
  await withMemory(async (db, members, context) => {
    let calls = 0;
    await extract(members, key, identity, 'Показываю картинку', async () => { calls++; return unchanged; });
    expect(calls).toBe(0);
    await extract(members, key, identity, 'Я делаю игры', async (_prompt, input) => {
      calls++;
      expect(JSON.parse(input)).toMatchObject({ address_as: null, facts: [], message: 'Я делаю игры' });
      return JSON.stringify({
        address_as: ' Ир ',
        add: [...Array.from({ length: 12 }, (_, i) => 'Проект ' + String(i).padStart(2, '0')), ' ПРОЕКТ 09 ',
          'Отправлять письма на private@example.org', 'У меня диабет', 'Зарплата 2000', '+7 (999) 123-45-67', 'Я'.repeat(121)],
        remove: [],
        forget_all: false,
      });
    });
    let profile = await members.read(key);
    expect(profile?.addressAs).toBe('Ир');
    expect(profile?.facts).toHaveLength(12);
    expect(profile?.facts[0]).toBe('Проект 01');
    expect(profile?.facts.at(-1)).toBe('Я'.repeat(80));
    expect(profile?.facts.filter(fact => fact.toLowerCase() === 'проект 09')).toHaveLength(1);
    await extract(members, key, identity, 'Мой новый проект', async () => { calls++; return unchanged; });
    expect(calls).toBe(1);

    await extract(members, key, identity, 'запомни мой проект', async () => { calls++; return unchanged; });
    await extract(members, key, identity, 'запомни проект', async () => { calls++; return unchanged; });
    expect(calls).toBe(1);

    await extract(members, key, { displayName: 'Ира', username: null }, 'забудь первый проект', async (_prompt, input) => {
      calls++;
      expect(JSON.parse(input).facts[0]).toBe('1. Проект 01');
      return '{"address_as":null,"add":["Godot"],"remove":[1],"forget_all":false}';
    }, true);
    profile = await members.read(key);
    expect(profile?.facts[0]).toBe('Проект 02');
    expect(profile?.facts.at(-1)).toBe('Godot');
    expect(await db.aiMemberProfile.findFirst()).toMatchObject({ displayName: 'Ира', username: null });

    await extract(members, key, identity, 'запомни ещё', async () => '{', true);
    expect(await members.read(key)).toEqual(profile);
    const forget = async () => unchanged.replace('false', 'true');
    await extract(members, key, identity, 'запомни, что я работаю в Godot', forget, true);
    expect(await members.read(key)).toEqual(profile);
    await context.record(thread, 5, { message_id: 1, date: 1 }, 5, 'Ира', 'Моя реплика');
    await extract(members, key, identity, 'забудь всё о первом проекте', forget, true);
    expect(await members.read(key)).toEqual(profile);
    expect(await db.aiChatMessage.count()).toBe(1);
    await extract(members, key, identity, 'Сотри, пожалуйста, все данные обо мне.', forget, true);
    expect(await members.read(key)).toBeNull();
    expect(await db.aiChatMessage.count()).toBe(0);
    expect(await members.historyDeletedAt(key.botId, key.userId)).toBeGreaterThan(0);
  });
});

test('full erasure from the extractor requires an addressed request and removes saved conversations', async () => {
  await withGameDirectory(() => withMemory(async (db, members, context) => {
    await members.setAddress(key, identity, 'Ира');
    await context.record(thread, 5, { message_id: 1, date: 1 }, 5, 'Ира', 'Моя реплика');
    const memory = new GameMemory(key.botId, key.chatId, 20, Number(key.userId));
    await memory.save({ history: [], requirements: [], message: 1 });
    const text = 'Я передумала. Забудь всё.';
    let calls = 0;
    const forget = async () => {
      calls++;
      return unchanged.replace('false', 'true');
    };
    const ambient = members.schedule(key, identity, text, false, memberMemoryTime(), forget)!;
    ambient.release();
    await ambient.done;
    expect(calls).toBe(1);
    expect((await members.read(key))?.addressAs).toBe('Ира');
    expect(await db.aiChatMessage.count()).toBe(1);
    expect(await members.historyDeletedAt(key.botId, key.userId)).toBe(0);
    expect(await GameMemory.count(key.botId, key.userId)).toBe(1);

    await extract(members, key, identity, text, forget, true);
    expect(calls).toBe(2);
    expect(await members.read(key)).toBeNull();
    expect(await db.aiChatMessage.count()).toBe(0);
    expect(await memory.read()).toBeUndefined();
  }));
});

test('a first extraction without safe facts or a safe address leaves no profile', async () => {
  await withMemory(async (db, members) => {
    await extract(members, key, identity, 'запомни: я работаю', async () => unchanged, true);
    await extract(members, key, identity, 'запомни: меня зовут Ирина', async () => JSON.stringify({
      address_as: 'private@example.org',
      add: ['У меня диабет'],
      remove: [1],
      forget_all: false,
    }), true);
    expect(await members.read(key)).toBeNull();
    expect(await db.aiMemberProfile.count()).toBe(0);
  });
});

test('normalizes and deduplicates extracted facts while retaining short Latin names', async () => {
  await withMemory(async (_db, members) => {
    const collect = (add: string[]) => extract(members, key, identity, 'запомни мой проект', async () =>
      JSON.stringify({ ...JSON.parse(unchanged), add }), true);
    await collect([
      'built confidential AI on hardware',
      'Создал конфиденциальный ИИ на железе',
      '  6.  • интересуется   разработкой игр ',
      'ИНТЕРЕСУЕТСЯ разработкой игр!',
      'Godot Engine',
      'Проект 1',
      '2.5D platformer',
      'Работает в Unity',
      'author predicts that another user will leave',
    ]);
    await collect([
      'Проект 10',
      'проект  1!',
      ' - 2) из Казани',
    ]);
    expect(await members.read(key)).toEqual({
      addressAs: null,
      facts: [
        'Создал конфиденциальный ИИ на железе', 'интересуется разработкой игр', 'Godot Engine',
        'Проект 1', '2.5D platformer', 'Работает в Unity', 'Проект 10', 'из Казани',
      ],
    });
  });
});

test('keeps Studio facts intact and only uses free slots for extractor additions', async () => {
  await withMemory(async (_db, members) => {
    const controller = new AiAssistantController({} as never, {} as never, members);
    const english = 'I build browser games professionally';
    const long = 'Делает игру '.padEnd(120, 'я');
    const saved = [english, long, ...Array.from({ length: 10 }, (_, i) => 'Игра ' + i)];
    await members.setAddress(key, identity, 'Ира');
    await controller.editProfile(key.botId, key.chatId, key.userId, { facts: saved });
    const collect = (add: string[], remove: number[] = []) => extract(members, key, identity, 'запомни мой проект', async () =>
      JSON.stringify({ ...JSON.parse(unchanged), add, remove }), true);

    await collect([]);
    await collect(['из Казани']);
    expect((await members.read(key))?.facts).toEqual(saved);

    await collect(['игра  1!', 'из Казани'], [1]);
    expect((await members.read(key))?.facts).toEqual([...saved.slice(1), 'из Казани']);
  });
});

test('deletes profiles emptied by extraction or Studio and preserves an address without facts', async () => {
  await withMemory(async (db, members) => {
    const emptyAddress = await members.setAddress(key, identity, '  ');
    expect(emptyAddress).toBe(false);
    expect(await db.aiMemberProfile.count()).toBe(0);
    await extract(members, key, identity, 'запомни мой город', async () =>
      unchanged.replace('"add":[]', '"add":["из Казани"]'), true);
    await extract(members, key, identity, 'забудь мой город', async () =>
      unchanged.replace('"remove":[]', '"remove":[1]'), true);
    expect(await db.aiMemberProfile.count()).toBe(0);

    const controller = new AiAssistantController({} as never, {} as never, members);
    await members.setAddress(key, identity, 'Ира');
    await members.edit(key, { facts: ['из Казани'] });
    await controller.editProfile(key.botId, key.chatId, key.userId, { facts: [] });
    expect(await members.read(key)).toEqual({ addressAs: 'Ира', facts: [] });
    expect(await controller.editProfile(key.botId, key.chatId, key.userId, { address_as: null })).toEqual({ ok: true });
    expect(await db.aiMemberProfile.count()).toBe(0);
  });
});

test('forget invalidates pending extraction and Studio only edits the selected bot/chat/member', async () => {
  await withMemory(async (_, members) => {
    const controller = new AiAssistantController({} as never, {} as never, members);
    await members.setAddress(key, identity, 'Сир');
    await members.setAddress({ ...key, botId: 'other' }, identity, 'Другой');
    expect(await controller.editProfile(key.botId, key.chatId, key.userId, { facts: 'Lua\nUnity', address_as: 'Ира' }))
      .toEqual({ ok: true });
    expect(await controller.listProfiles('fixture')).toEqual([
      expect.objectContaining({ id: '-100/5', user_id: '5', address_as: 'Ира', facts: 'Lua; Unity', facts_lines: 'Lua\nUnity' }),
    ]);
    await controller.editProfile(key.botId, key.chatId, key.userId, { facts: ['Godot'], address_as: null });
    expect(await members.read(key)).toEqual({ addressAs: null, facts: ['Godot'] });

    let entered!: () => void;
    let respond!: (raw: string) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const answer = new Promise<string>(resolve => { respond = resolve; });
    const pending = extract(members, key, identity, 'Я работаю над игрой', () => { entered(); return answer; });
    await started;
    await controller.deleteProfile(key.botId, key.chatId, key.userId);
    respond(unchanged.replace('"add":[]', '"add":["Делаю игру"]'));
    await pending;
    expect(await members.read(key)).toBeNull();
    expect((await members.read({ ...key, botId: 'other' }))?.addressAs).toBe('Другой');
  });
});

test('Studio deletion protects an absent profile without hiding game or reply history', async () => {
  await withGameDirectory(() => withMemory(async (_, members, context) => {
    const controller = new AiAssistantController({} as never, {} as never, members);
    const otherChat = { ...key, chatId: '-200' };
    await members.setAddress(otherChat, identity, 'Ирина');
    const requests: string[][] = [];
    const group = groupFixture(members, context, { gameModel: 'games' }, async (_cfg, history) => {
      requests.push(history.map(turn => turn.content));
      return 'Ответ';
    });
    await group.send('@GameDevBot Начало разговора');

    let entered!: () => void;
    let respond!: (raw: string) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const answer = new Promise<string>(resolve => { respond = resolve; });
    const pending = extract(members, key, identity, 'Я работаю над игрой', () => { entered(); return answer; });
    await started;
    const addition = unchanged.replace('"add":[]', '"add":["Godot"]');
    const other = extract(members, otherChat, identity, 'запомни: работаю в Godot', async () => addition, true);
    await controller.deleteProfile(key.botId, key.chatId, key.userId);
    respond(addition);
    await pending;
    await other;
    expect(await members.read(key)).toBeNull();
    expect(await members.read(otherChat)).toEqual({ addressAs: 'Ирина', facts: ['Godot'] });
    expect(await members.historyDeletedAt(key.botId, key.userId)).toBe(0);
    expect(await GameMemory.count(key.botId, key.userId)).toBe(1);
    await group.send('Продолжение', {
      reply_to_message: { from: group.bot.botInfo, message_id: 2, date: 1, text: 'Ответ' },
    });
    expect(requests[1]).toEqual(['Начало разговора', 'Ответ', 'Продолжение']);
  }));
});

test('stores the newest chat messages per bot and chat, omits the current message and cascades deletes', async () => {
  await withMemory(async (db, members, context) => {
    expect([undefined, null, '', '  ', '2', '55', '-1', 'invalid'].map(chatContextLimit)).toEqual([0, 0, 0, 0, 2, 50, 0, 0]);
    const write = (messageId: number, text: string, limit = 2, chat = thread) =>
      context.record(chat, limit, { message_id: messageId, date: 1 }, 5, 'Ира', text);
    await write(2, 'Игра');
    await write(4, 'x'.repeat(510));
    await write(3, 'Godot');
    await write(1, 'too old');
    await write(4, 'duplicate');
    await write(5, 'disabled', 0);
    await write(1, 'another chat', 2, { ...thread, chatId: '-200' });
    await write(6, 'another topic', 1, { ...thread, threadId: 1 });
    expect(await context.recent({ ...thread, threadId: 1 }, 8, 2)).toEqual([{ authorName: 'Ира', text: 'another topic' }]);
    expect(await context.recent(thread, 4, 2)).toEqual([{ authorName: 'Ира', text: 'Godot' }]);
    expect(await context.recent(thread, 8, 2)).toEqual([
      { authorName: 'Ира', text: 'Godot' },
      { authorName: 'Ира', text: 'x'.repeat(500) },
    ]);
    expect(await context.recent(thread, 8, 0)).toEqual([]);
    expect(await db.aiChatMessage.count()).toBe(4);
    await members.setAddress(key, identity, 'Сир');
    await db.$executeRawUnsafe("DELETE FROM bots WHERE id = 'fixture'");
    expect(await db.aiChatMessage.count()).toBe(0);
    expect(await db.aiMemberProfile.count()).toBe(0);
  });
});

test('limits the profile and chat blocks and keeps the latest chat lines', () => {
  const facts = Array.from({ length: 12 }, (_, i) => String(i).padStart(2, '0') + 'а'.repeat(78));
  const profile = boundedMemberProfile({ addressAs: 'Сир', facts });
  expect(JSON.stringify(profile).length).toBeLessThanOrEqual(600);
  expect(profile.facts).not.toContain(facts[0]);
  expect(profile.facts.at(-1)).toBe(facts.at(-1));
  const lines = Array.from({ length: 10 }, (_, i) => ({ authorName: 'Имя ' + i, text: 'а'.repeat(500) }));
  const chat = boundedChatContext(lines);
  expect(JSON.stringify(chat).length).toBeLessThanOrEqual(2500);
  expect(chat.map(line => line.author)).toEqual(['Имя 6', 'Имя 7', 'Имя 8', 'Имя 9']);
});

test('uses group profile commands, captures human messages, and extracts after replies', async () => {
  await withMemory(async (db, members, context) => {
    const bot = new Bot('42:test', { botInfo: { id: 42, is_bot: true, username: 'GameDevBot', first_name: 'Bot' } as never });
    const group = { id: -100, type: 'supergroup' } as const;
    const from = { id: 5, is_bot: false, first_name: 'Ирина', last_name: 'Волкова', username: 'volk' };
    let id = 0;
    let nextCalls = 0;
    const sent: string[] = [];
    const destinations: number[] = [];
    const turns: Parameters<AiAssistantService['groupAnswer']>[2][] = [];
    const events: string[] = [];
    const jobs: Promise<void>[] = [];
    const schedule = members.schedule.bind(members);
    members.schedule = (...args) => {
      const job = schedule(...args);
      if (job) jobs.push(job.done);
      return job;
    };
    let completeExtraction!: () => void;
    const extractionStarted = new Promise<void>(resolve => { completeExtraction = resolve; });
    let releaseExtraction!: (value: string) => void;
    const extractor = new Promise<string>(resolve => { releaseExtraction = resolve; });
    bot.api.config.use(async (_, method, payload) => {
      if (method === 'getChatMember') return { ok: true, result: { status: 'member' } } as never;
      const { chat_id, text } = payload as { chat_id: number; text: string };
      sent.push(text);
      destinations.push(chat_id);
      events.push('sent');
      return { ok: true, result: { message_id: ++id, date: 1 } } as never;
    });
    registerGroupChat(bot, '-100', { memberMemory: true, chatContextMessages: '30' } as AiConfig, {
      isConfigured: () => true,
      postComment: async () => '',
      spontaneousAvailable: async () => false,
      groupAnswer: async (_config, _history, actor) => { turns.push(actor); return 'Ответ модели'; },
      extractProfile: async (_config, _prompt, input) => {
        events.push('extract');
        if (JSON.parse(input).message === 'Я работаю в Godot') {
          return unchanged.replace('"add":[]', '"add":["Работает в Godot"]');
        }
        completeExtraction();
        return extractor;
      },
    }, 'fixture', { members, context });
    bot.on('message', () => { nextCalls++; });

    async function send(fields: object, chat: number = group.id, user = from) {
      id++;
      await bot.handleUpdate({ update_id: id, message: { date: 1, chat: { ...group, id: chat }, from: user, message_id: id, ...fields } } as never);
    }
    const tagged = (text: string) => ({ text: '@GameDevBot ' + text, entities: [{ type: 'mention', offset: 0, length: 11 }] });
    const command = (text: string) => ({ text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] });

    await send({ text: 'Последние новости', video: {} });
    await send({ video: {}, caption: 'Кадры из игры' });
    await send({ photo: [{}] });
    await send({ document: { file_name: 'design.txt' } });
    await send({ text: 'Чужой чат' }, -200);
    await send(tagged('называй меня Сир'));
    await members.edit(key, { facts: ['Делает платформер'] });
    await members.setAddress({ ...key, userId: '6' }, identity, 'Другой');
    await send(command('/me'), -200);
    await send(command('/me'));
    expect(sent[1]).toBe('Обращение: Сир\n• Делает платформер');
    expect(destinations).toEqual([group.id, from.id]);
    expect(turns).toHaveLength(0);

    const sentBefore = events.length;
    await send(tagged('запомни: делаю игры на Godot'));
    await extractionStarted;
    expect(events.slice(sentBefore)).toEqual(['sent', 'extract']);
    expect(turns[0].memberProfile).toEqual({ addressAs: 'Сир', facts: ['Делает платформер'] });
    const contextTexts = turns[0].chatContext?.map(line => line.text) ?? [];
    expect(contextTexts.slice(0, 4)).toEqual(['Последние новости', 'Кадры из игры', '[фото]', '[файл design.txt]']);
    expect(contextTexts).not.toContain('Чужой чат');
    expect(contextTexts).not.toContain('/me');
    expect(contextTexts).not.toContain('@GameDevBot запомни: делаю игры на Godot');
    expect(turns[0].chatContext?.[4]?.authorName).toBe('Ирина Волкова');
    expect(contextTexts).toHaveLength(5);
    expect(contextTexts).not.toContain(sent[0]);
    expect(contextTexts).not.toContain(sent[1]);

    await send(command('/forget'));
    releaseExtraction(unchanged);
    expect(await members.read(key)).toBeNull();
    await send(tagged('обращайся ко мне как Сир'));
    await send({ text: 'забудь всё обо мне', reply_to_message: { from: bot.botInfo, message_id: 1 } });
    expect(await members.read(key)).toBeNull();
    expect((await members.read({ ...key, userId: '6' }))?.addressAs).toBe('Другой');
    expect(sent.slice(-3)).toEqual(['Данные удалены.', 'Буду обращаться к тебе так: Сир.', 'Данные удалены.']);
    await send({
      text: 'Я работаю в Godot',
      forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Другой участник' },
    }, group.id, { ...from, id: 8 });
    await send({ text: 'Я работаю в Godot' }, group.id, { ...from, id: 9 });
    await Promise.all(jobs);
    expect(await members.read({ ...key, userId: '8' })).toBeNull();
    expect(await db.aiChatMessage.count({ where: { userId: '8' } })).toBe(0);
    expect((await members.read({ ...key, userId: '9' }))?.facts).toEqual(['Работает в Godot']);
    expect(turns).toHaveLength(1);
    expect(nextCalls).toBe(14);
    expect(await db.aiChatMessage.count({ where: { userId: '42' } })).toBe(0);
    expect(await db.aiChatMessage.count({ where: { userId: key.userId } })).toBe(0);
  });
});

test('coalesces waiting extractions and persists the daily limit across deletion and restarts', async () => {
  await withMemory(async (db, members) => {
    const calls: string[] = [];
    let start!: () => void;
    let finish!: (value: string) => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const first = new Promise<string>(resolve => { finish = resolve; });
    const call: Parameters<MemberMemory['schedule']>[5] = async (_prompt, input) => {
      calls.push(JSON.parse(input).message);
      if (calls.length === 1) {
        start();
        return first;
      }
      return unchanged;
    };
    const active = extract(members, key, identity, 'запомни активную задачу', call, true);
    await started;
    const replaced = extract(members, key, identity, 'запомни старую задачу', call, true);
    const latest = extract(members, key, identity, 'запомни новую задачу', call, true);
    await replaced;
    expect(calls).toEqual(['запомни активную задачу']);
    finish(unchanged);
    await Promise.all([active, latest]);
    expect(calls).toEqual(['запомни активную задачу', 'запомни новую задачу']);

    for (let attempt = 2; attempt < 30; attempt++) {
      await extract(members, key, identity, 'запомни ' + attempt, call, true);
    }
    await members.forgetFromGroup(key);
    const restarted = new MemberMemory(db as PrismaService);
    await extract(restarted, { ...key, chatId: '-200' }, identity, 'запомни сверх лимита', call, true);
    expect(calls).toHaveLength(30);
    expect(await restarted.read(key)).toBeNull();

    await db.aiMemberExtraction.updateMany({ data: { day: 0, lastExtractedAt: memberMemoryTime() - 120_001 } });
    await extract(restarted, key, identity, 'Я работаю в Godot', call);
    expect(calls).toHaveLength(31);
  });
});

function groupFixture(
  members: MemberMemory,
  context: ChatContext,
  config: Partial<AiConfig>,
  groupAnswer: AiAssistantService['groupAnswer'],
) {
  const bot = new Bot('42:test', { botInfo: { id: 42, is_bot: true, username: 'GameDevBot', first_name: 'Bot' } as never });
  const from = { id: 5, is_bot: false, first_name: 'Ирина' };
  const sent: string[] = [];
  const extracts: string[] = [];
  const jobs: Promise<void>[] = [];
  let id = 0;
  const schedule = members.schedule.bind(members);
  members.schedule = (...args) => {
    const job = schedule(...args);
    if (job) jobs.push(job.done);
    return job;
  };
  bot.api.config.use(async (_, method, payload) => {
    if (method === 'getChatMember' || method === 'deleteMessage' || method === 'deleteMessages') {
      return { ok: true, result: method === 'getChatMember' ? { status: 'member' } : true } as never;
    }
    sent.push((payload as { text: string }).text);
    return { ok: true, result: { message_id: ++id, date: 1 } } as never;
  });
  registerGroupChat(bot, scope.chatId, config as AiConfig, {
    isConfigured: () => true,
    postComment: async () => '',
    spontaneousAvailable: async () => false,
    groupAnswer,
    extractProfile: async (_config, _prompt, input) => {
      extracts.push(JSON.parse(input).message);
      return unchanged.replace('"add":[]', '"add":["Извлечённый факт"]');
    },
  }, scope.botId, { members, context });

  function update(kind: 'message' | 'edited_message', text: string, fields: object = {}) {
    id++;
    const entities = text.startsWith('@GameDevBot ')
      ? [{ type: 'mention', offset: 0, length: 11 }]
      : text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.length }] : undefined;
    return bot.handleUpdate({ update_id: id, [kind]: {
      date: 1, chat: { id: Number(scope.chatId), type: 'supergroup' }, from, message_id: id, text, entities, ...fields,
    } } as never);
  }
  return {
    bot, sent, extracts, jobs,
    send: (text: string, fields?: object) => update('message', text, fields),
    edit: (text: string, fields: object) => update('edited_message', text, fields),
  };
}

test('charges only admitted addressed messages and invalidates a job waiting for the main reply', async () => {
  await withMemory(async (_, members, context) => {
    let entered!: () => void;
    let answer!: (value: string) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<string>(resolve => { answer = resolve; });
    const group = groupFixture(members, context, { memberMemory: true, groupRequestLimit: 1 }, async () => {
      entered();
      return pending;
    });
    await members.setAddress(key, identity, 'Сир');
    const update = group.send('@GameDevBot Объясни термин');
    await started;
    expect(group.jobs).toHaveLength(1);
    expect(group.extracts).toEqual([]);
    await group.send('@GameDevBot запомни, что я работаю в Godot');
    expect(group.jobs).toHaveLength(1);
    const controller = new AiAssistantController({} as never, {} as never, members);
    await controller.deleteProfile(key.botId, key.chatId, key.userId);
    answer('Ответ');
    await update;
    await Promise.all(group.jobs);
    expect(group.extracts).toEqual([]);
    expect(await members.read(key)).toBeNull();

    const fresh = groupFixture(members, context, { memberMemory: true }, async () => 'Ответ');
    await fresh.send('@GameDevBot Объясни термин');
    await Promise.all(fresh.jobs);
    expect(fresh.extracts).toEqual(['Объясни термин']);
    expect((await members.read(key))?.facts).toEqual(['Извлечённый факт']);
  });
});

test('memory disabled and raw mode forward address requests and preserve the applicable deletion paths', async () => {
  await withMemory(async (_, members, context) => {
    const received: Array<{ text: string; profile: unknown }> = [];
    const answer: AiAssistantService['groupAnswer'] = async (_cfg, history, actor) => {
      received.push({ text: history.at(-1)!.content, profile: actor.memberProfile });
      return 'Ответ модели';
    };
    const group = groupFixture(members, context, { memberMemory: false }, answer);
    await members.setAddress(key, identity, 'Старое');
    await group.send('@GameDevBot называй меня Сир');
    expect((await members.read(key))?.addressAs).toBe('Старое');
    await group.send('@GameDevBot забудь всё обо мне');
    expect(await members.read(key)).toBeNull();
    await group.send('@GameDevBot называй меня Сир');
    expect(await members.read(key)).toBeNull();
    expect(group.jobs).toEqual([]);

    const raw = groupFixture(members, context, { memberMemory: true, rawMode: true }, answer);
    await members.setAddress(key, identity, 'Старое');
    await raw.send('@GameDevBot называй меня Сир');
    expect((await members.read(key))?.addressAs).toBe('Старое');
    expect(raw.jobs).toEqual([]);
    expect(received).toEqual([
      { text: 'называй меня Сир', profile: undefined },
      { text: 'называй меня Сир', profile: undefined },
      { text: 'называй меня Сир', profile: undefined },
    ]);
    await raw.send('/me');
    expect(raw.sent.at(-1)).toBe('Обращение: Старое');
    await raw.send('/forget');
    expect(raw.sent.at(-1)).toBe('Данные удалены.');
    expect(await members.read(key)).toBeNull();
  });
});

test('all group erasure forms delete profile, transcript and games, cancel waiting extraction and preserve its budget', async () => {
  await withGameDirectory(() => withMemory(async (db, members, context) => {
    const anotherMember = { ...key, userId: '6' };
    const anotherBot = { ...key, botId: 'other' };
    const counters = { botId: key.botId, memberKey: extractionMemberKey(key.botId, key.userId) };
    await members.setAddress(anotherMember, identity, 'Сосед');
    await members.setAddress(anotherBot, identity, 'Другой бот');
    await context.record({ ...thread, botId: anotherBot.botId }, 20, { message_id: 21, date: 1 }, 5, 'Ира', 'Другой бот');
    await context.record(thread, 20, { message_id: 22, date: 1 }, 6, 'Сосед', 'Другой участник');

    for (const [command, config] of [
      ['/forget', { memberMemory: false, chatContextMessages: 0 }],
      ['@GameDevBot забудь всё обо мне', { memberMemory: true, rawMode: true }],
      ['@GameDevBot Сотри, пожалуйста, все данные обо мне', { memberMemory: true, chatContextMessages: 20 }],
    ] as const) {
      await members.setAddress(key, identity, 'Ира');
      for (const [index, target] of [thread, { ...thread, threadId: 7 }, { ...thread, chatId: '-200' }].entries()) {
        await context.record(target, 20, { message_id: 30 + index, date: 1 }, 5, 'Ира', 'Реплика');
      }
      await extract(members, key, identity, 'запомни мой проект', async () => unchanged, true);
      const budget = await db.aiMemberExtraction.findFirstOrThrow({ where: counters });
      const waiting = members.schedule(key, identity, 'Мой проект', false, memberMemoryTime(), async () => {
        throw Error('Cancelled extraction ran');
      })!;

      const group = groupFixture(members, context, config, async () => { throw Error('Unexpected answer'); });
      await group.send(command, { chat: { id: -200, type: 'supergroup' } });
      expect(await members.read(key)).toEqual({ addressAs: 'Ира', facts: [] });
      expect(group.sent).toEqual([]);

      const memory = new GameMemory(key.botId, '-300', 15, Number(key.userId));
      await memory.save({ history: [], requirements: [], message: 1 });
      await group.send(command);
      expect(group.sent).toEqual(['Данные удалены.']);
      expect(await memory.read()).toBeUndefined();
      expect(await members.read(key)).toBeNull();
      expect(await db.aiChatMessage.count({ where: { botId: key.botId, userId: key.userId } })).toBe(0);
      const state = await db.aiMemberExtraction.findFirstOrThrow({ where: counters });
      expect(state).toMatchObject({ day: budget.day, count: budget.count, lastExtractedAt: budget.lastExtractedAt });
      await waiting.done;
      expect(group.jobs).toEqual([]);
      expect(state.deletedAt ?? 0).toBeGreaterThan(0);
    }
    expect(await db.aiMemberProfile.count()).toBe(2);
    expect(await db.aiChatMessage.count()).toBe(2);
  }));
});

test('applies a safe direct address after moderation and never saves or echoes a rejected one', async () => {
  await withMemory(async (db, members, context) => {
    const group = groupFixture(members, context, { memberMemory: true, chatContextMessages: 5 }, async () => 'Ответ модели');
    await members.setAddress(key, identity, 'Старое');
    group.bot.on('message:text', async ctx => {
      expect((await members.read(key))?.addressAs).toBe(ctx.msg.text.endsWith('Новое') ? 'Старое' : 'Новое');
      if (ctx.msg.text.endsWith('Запрещённое')) await ctx.deleteMessage();
    });

    await group.send('@GameDevBot называй меня Новое');
    expect((await members.read(key))?.addressAs).toBe('Новое');
    expect(group.sent).toEqual(['Буду обращаться к тебе так: Новое.']);
    await group.send('@GameDevBot называй меня Запрещённое');
    expect(group.sent).toHaveLength(1);
    await group.send('@GameDevBot называй меня private@example.org');
    await group.send('@GameDevBot называй меня +7 (999) 123-45-67');
    expect(group.sent.slice(1)).toEqual(['Так не запомню', 'Так не запомню']);
    expect((await members.read(key))?.addressAs).toBe('Новое');
    expect(await db.aiChatMessage.findMany({ select: { text: true } })).toEqual([{ text: '@GameDevBot называй меня Новое' }]);
    expect(group.jobs).toEqual([]);
  });
});

test('edits update retained context only within the same bot, chat and topic', async () => {
  await withMemory(async (db, members, context) => {
    const topic = { message_thread_id: 23, is_topic_message: true };
    const group = groupFixture(members, context, { chatContextMessages: 1 }, async () => 'Ответ модели');
    const message = { ...topic, message_id: 30 };
    await group.send('Первый текст', { ...topic, message_id: 29 });
    await group.send('Старый текст', message);
    await group.edit('Вытесненная реплика', { ...topic, message_id: 29 });
    await group.edit('Чужая тема', { ...message, message_thread_id: 24 });
    await group.edit('Чужой чат', { ...message, chat: { id: -200, type: 'supergroup' } });
    expect(await db.aiChatMessage.findMany({ select: { text: true } })).toEqual([{ text: 'Старый текст' }]);
    await group.edit('/' + 'я'.repeat(510), message);
    expect(await db.aiChatMessage.findMany({ select: { text: true } })).toEqual([{ text: '/' + 'я'.repeat(499) }]);
    await group.edit('', { ...message, text: undefined, photo: [{}], caption: 'Новая подпись' });
    expect(await db.aiChatMessage.findMany({ select: { text: true } })).toEqual([{ text: 'Новая подпись' }]);
    await group.edit('', { ...message, text: undefined, photo: [{}] });
    expect(await db.aiChatMessage.findMany({ select: { text: true } })).toEqual([{ text: '[фото]' }]);
  });
});

test('chat context requires a positive limit for inserts, edits and model input but still honors deletions', async () => {
  await withMemory(async (db, members, context) => {
    const old = { message_id: 1, date: 1 };
    await context.record(thread, 5, old, 5, 'Ира', 'Исходный текст');
    for (const config of [{}, { chatContextMessages: null }, { chatContextMessages: '' }, { chatContextMessages: 0 }]) {
      const group = groupFixture(members, context, config, async (_cfg, _history, actor) => {
        expect(actor.chatContext).toBeUndefined();
        return 'Ответ модели';
      });
      await group.send('Обычная реплика', { message_id: 2 });
      await group.edit('Правка при выключенном контексте', old);
      await group.send('@GameDevBot Вопрос', { message_id: 3 });
      expect(group.sent).toEqual(['Ответ модели']);
      expect(await db.aiChatMessage.findMany({ select: { text: true } })).toEqual([{ text: 'Исходный текст' }]);
    }
    const { bot } = groupFixture(members, context, { chatContextMessages: 0 }, async () => 'Ответ');
    await bot.api.deleteMessage(Number(scope.chatId), old.message_id);
    expect(await db.aiChatMessage.count()).toBe(0);
  });
});

test('erasure removes migrated game conversations and suppresses cached and uncached bot replies', async () => {
  await withGameDirectory(directory => withMemory(async (db, members, context) => {
    const config = { gameModel: 'games' };
    const requests: string[][] = [];
    const answer: AiAssistantService['groupAnswer'] = async (_cfg, history) => {
      requests.push(history.map(turn => turn.content));
      return history.length === 1 && history[0].content === 'Мой старый факт' ? 'Ответ со старым фактом' : 'Новый ответ';
    };
    const group = groupFixture(members, context, config, answer);
    const topic = { message_thread_id: 23, is_topic_message: true };
    const flatKey = createHash('sha256').update(JSON.stringify([scope.botId, scope.chatId, 23, 5])).digest('hex');
    const flatFile = join(directory, 'ai-conversations', flatKey);
    mkdirSync(join(directory, 'ai-conversations'));
    writeFileSync(flatFile, JSON.stringify({
      history: [{ role: 'user', content: 'Старый факт в другой теме' }], requirements: [], message: 1,
    }));
    const legacy = new GameMemory(scope.botId, scope.chatId, 23, 5);
    expect((await legacy.read())?.message).toBe(1);
    expect(existsSync(flatFile)).toBe(false);

    await group.send('@GameDevBot Мой старый факт');
    expect(await GameMemory.count(key.botId, key.userId)).toBe(2);
    await group.send('@GameDevBot Сотри, пожалуйста, все данные обо мне');
    expect(group.sent).toEqual(['Ответ со старым фактом', 'Данные удалены.']);
    expect(await legacy.read()).toBeUndefined();
    expect(existsSync(join(directory, 'ai-conversations', 'members', extractionMemberKey(key.botId, key.userId)))).toBe(false);
    const oldReply = {
      reply_to_message: {
        from: group.bot.botInfo, message_id: 2, date: 1, text: 'Ответ со старым фактом',
        document: { file_id: 'old-file', file_name: 'old.txt' },
      },
      quote: { text: 'старым фактом', position: 9 },
    };
    await group.send('Продолжим сначала?', oldReply);

    const restarted = groupFixture(new MemberMemory(db as PrismaService), context, {}, answer);
    await restarted.send('Вопрос после перезапуска', oldReply);

    const topicGroup = groupFixture(members, context, config, answer);
    await topicGroup.send('@GameDevBot Начнём новую тему', topic);
    await topicGroup.send('@GameDevBot Продолжим в теме', topic);
    expect(requests).toEqual([
      ['Мой старый факт'], ['Продолжим сначала?'], ['Вопрос после перезапуска'],
      ['Начнём новую тему'], ['Начнём новую тему', 'Новый ответ', 'Продолжим в теме'],
    ]);
  }));
});

test('a personal reply chain starts fresh for another member, including its saved conversation', async () => {
  await withGameDirectory(() => withMemory(async (_, members, context) => {
    for (const config of [{}, { gameModel: 'games' }]) {
      const requests: string[][] = [];
      const group = groupFixture(members, context, config, async (_cfg, history) => {
        requests.push(history.map(turn => turn.content));
        return 'Ответ на ' + history.at(-1)?.content;
      });
      const secondMember = { id: 6, is_bot: false, first_name: 'Олег' };
      await group.send('@GameDevBot Личный факт');
      await group.send('@GameDevBot Своя история', { from: secondMember });
      await group.send('Другой вопрос', {
        from: secondMember,
        reply_to_message: { from: group.bot.botInfo, message_id: 2, date: 1, text: 'Ответ на Личный факт' },
        quote: { text: 'Личный факт', position: 9 },
      });
      await group.send('/forget');
      await group.send('Уточнение', {
        from: secondMember,
        reply_to_message: { from: group.bot.botInfo, message_id: 6, date: 1, text: 'Ответ на Другой вопрос' },
      });
      expect(requests).toEqual([
        ['Личный факт'], ['Своя история'], ['Другой вопрос'],
        ['Другой вопрос', 'Ответ на Другой вопрос', 'Уточнение'],
      ]);
      if ('gameModel' in config) {
        const saved = await new GameMemory(key.botId, key.chatId, 0, secondMember.id).read();
        expect(saved?.history.map(turn => turn.content)).toEqual([
          'Другой вопрос', 'Ответ на Другой вопрос', 'Уточнение', 'Ответ на Уточнение',
        ]);
      }
    }
  }));
});

test('/forget blocks a game save already waiting for Telegram to deliver the answer', async () => {
  await withGameDirectory(() => withMemory(async (_, members, context) => {
    const group = groupFixture(members, context, { gameModel: 'games' }, async () => 'Ответ в процессе');
    let sending!: () => void;
    let sent!: () => void;
    const started = new Promise<void>(resolve => { sending = resolve; });
    const waiting = new Promise<void>(resolve => { sent = resolve; });
    group.bot.api.config.use(async (previous, method, payload, signal) => {
      if (method === 'sendMessage' && 'text' in payload && payload.text === 'Ответ в процессе') {
        sending();
        await waiting;
      }
      return previous(method, payload, signal);
    });
    const pending = group.send('@GameDevBot Вопрос');
    await started;
    try {
      await group.send('/forget');
      expect(group.sent).toEqual(['Данные удалены.']);
    } finally {
      sent();
    }
    await pending;
    expect(await GameMemory.count(key.botId, key.userId)).toBe(0);
  }));
});

test('raw mode writes neither new messages nor edits to retained context', async () => {
  await withMemory(async (db, members, context) => {
    const old = { message_id: 20, date: 1 };
    await context.record(thread, 20, old, 5, 'Ира', 'Сохранено раньше');
    const raw = groupFixture(members, context, { memberMemory: true, rawMode: true }, async () => 'Ответ модели');
    await raw.send('Обычная реплика');
    await raw.send('@GameDevBot Вопрос');
    await raw.edit('Правка в сыром режиме', old);
    expect(raw.sent).toEqual(['Ответ модели']);
    expect(await db.aiChatMessage.findMany({ select: { text: true } })).toEqual([{ text: 'Сохранено раньше' }]);
  });
});

test('/me instructs the member to start the bot privately and retry in the group without a deletion timer', async () => {
  await withMemory(async (db, members, context) => {
    await members.setAddress(key, identity, 'Ира');
    await members.edit(key, { facts: ['Делает платформер'] });
    const group = groupFixture(members, context, {}, async () => 'Ответ модели');
    const messages: object[] = [];
    const deletes: object[] = [];
    group.bot.api.config.use(async (previous, method, payload, signal) => {
      if (method === 'sendMessage') {
        messages.push(payload);
        if ('chat_id' in payload && payload.chat_id === 5) {
          return { ok: false, error_code: 403, description: 'Bot cannot start a conversation' };
        }
      }
      if (method === 'deleteMessage') deletes.push(payload);
      return previous(method, payload, signal);
    });

    let deletionTimer = false;
    const setTimer = globalThis.setTimeout;
    const interceptTimer = (...[callback, delay, ...args]: Parameters<typeof setTimeout>) => {
      if (delay !== 60_000) return setTimer(callback, delay, ...args);
      deletionTimer = true;
      const handle = setTimer(() => undefined, delay);
      clearTimeout(handle);
      return handle;
    };
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
      Object.assign(interceptTimer, { __promisify__: setTimer.__promisify__ }),
    );
    try {
      await group.send('/me', { message_thread_id: 23, is_topic_message: true });
      expect(messages).toEqual([
        expect.objectContaining({ chat_id: 5, text: 'Обращение: Ира\n• Делает платформер' }),
        expect.objectContaining({
          chat_id: -100,
          message_thread_id: 23,
          reply_parameters: { message_id: 1 },
          text: 'Открой личку со мной и нажми /start, потом повтори /me здесь — пришлю, что о тебе помню.',
        }),
      ]);
      expect(deletes).toEqual([]);
      expect(deletionTimer).toBe(false);
      expect(await db.aiChatMessage.count()).toBe(0);
    } finally {
      timer.mockRestore();
    }
  });
});

test('Gemini answers messages without running automatic profile extraction', async () => {
  await withMemory(async (_, members, context) => {
    const group = groupFixture(members, context, { provider: 'gemini', memberMemory: true }, async () => 'Ответ модели');
    await group.send('@GameDevBot запомни, что я работаю в Godot');
    expect(group.sent).toEqual(['Ответ модели']);
    expect(group.jobs).toEqual([]);
    expect(await members.read(key)).toBeNull();
  });
});

test('reads and edits ordinary group replies in chat context thread zero', async () => {
  await withMemory(async (db, members, context) => {
    const windows: unknown[] = [];
    const { send, edit } = groupFixture(members, context, { chatContextMessages: 5 }, async (_cfg, _history, actor) => {
      windows.push(actor.chatContext);
      return 'Ответ';
    });
    await send('Реплика в ветке ответа', { message_thread_id: 23 });
    await edit('Исправленная реплика', { message_id: 1, message_thread_id: 23 });
    await send('Реплика без ветки');
    await send('@GameDevBot Вопрос', { message_thread_id: 24 });
    expect(windows).toEqual([[
      { authorName: 'Ирина', text: 'Исправленная реплика' },
      { authorName: 'Ирина', text: 'Реплика без ветки' },
    ]]);
    expect(await db.aiChatMessage.count({ where: { threadId: 0 } })).toBe(3);
  });
});

test('loads and saves separate game conversations in ordinary group reply threads', async () => {
  await withGameDirectory(() => withMemory(async (_db, members, context) => {
    const thread = { message_thread_id: 23 };
    const game = new GameMemory(key.botId, key.chatId, 23, Number(key.userId));
    const requests: string[][] = [];
    const group = groupFixture(members, context, { gameModel: 'games' }, async (_cfg, history) => {
      requests.push(history.map(turn => turn.content));
      return 'Ответ';
    });
    await group.send('@GameDevBot Начнём игру', thread);
    expect((await game.read())?.history.map(turn => turn.content)).toEqual(['Начнём игру', 'Ответ']);
    await group.send('@GameDevBot Другая игра', { message_thread_id: 24 });
    await group.send('@GameDevBot Продолжим игру', thread);
    expect(requests).toEqual([
      ['Начнём игру'], ['Другая игра'], ['Начнём игру', 'Ответ', 'Продолжим игру'],
    ]);
  }));
});

test('chat context runs after moderation and gives the model the full preceding window for its topic', async () => {
  await withMemory(async (db, members, context) => {
    const windows: unknown[] = [];
    const { bot, send } = groupFixture(members, context, { chatContextMessages: 1 }, async (_cfg, _history, actor) => {
      windows.push(actor.chatContext);
      return 'Ответ';
    });
    let previouslySaved = 0;
    bot.on('message', async (ctx, next) => {
      if (ctx.msg.forward_origin) await ctx.deleteMessage();
      if (ctx.msg.text === 'Второй топик') previouslySaved = ctx.msg.message_id;
      if (ctx.msg.text === '/purge') await ctx.api.deleteMessages(ctx.chat.id, [previouslySaved]);
      await next();
    });
    const topic = { message_thread_id: 23, is_topic_message: true };
    const other = { message_thread_id: 24, is_topic_message: true };
    await send('Текст в первом топике', topic);
    await send('@GameDevBot Удалённая пересылка', { ...topic, forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Автор' } });
    await send('Второй топик', other);
    await send('@GameDevBot Вопрос', topic);
    expect(windows).toEqual(Array(2).fill([{ authorName: 'Ирина', text: 'Текст в первом топике' }]));
    expect(await db.aiChatMessage.findMany({ orderBy: { threadId: 'asc' }, select: { threadId: true, text: true } })).toEqual([
      { threadId: 23, text: '@GameDevBot Вопрос' },
      { threadId: 24, text: 'Второй топик' },
    ]);
    await send('/purge');
    expect(await db.aiChatMessage.count({ where: { threadId: 24 } })).toBe(0);
  });
});
