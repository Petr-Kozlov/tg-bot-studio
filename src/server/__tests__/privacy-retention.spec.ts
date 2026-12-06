import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import type { PrismaService } from '../database/prisma.service';
import { RetentionService } from '../database/retention.service';
import { ChatContext } from '../modules/ai-assistant/chat-context';
import { GameMemory } from '../modules/ai-assistant/game-memory';
import { MemberMemory, memberMemoryTime } from '../modules/ai-assistant/member-memory';
import { PrivacyRuntime } from '../modules/privacy/privacy.runtime';

async function withMemory(run: (db: PrismaClient) => Promise<void>) {
  const db = new PrismaClient({ adapter: new PrismaLibSql({ url: 'file::memory:?cache=shared' }) });
  try {
    await db.$executeRawUnsafe('PRAGMA foreign_keys = ON');
    await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS bots(id TEXT PRIMARY KEY NOT NULL)');
    await db.$executeRawUnsafe("INSERT INTO bots(id) VALUES ('one'), ('two')");
    const migration = readFileSync('prisma/migrations/20261202000000_ai_member_memory/migration.sql', 'utf8');
    for (const sql of migration.split(';').filter(part => part.trim())) await db.$executeRawUnsafe(sql);
    const summaryMigration = readFileSync('prisma/migrations/20261206000000_ai_context_summaries/migration.sql', 'utf8');
    for (const sql of summaryMigration.split(';').filter(part => part.trim())) await db.$executeRawUnsafe(sql);
    const digestMigration = readFileSync('prisma/migrations/20261207000000_ai_daily_digest/migration.sql', 'utf8');
    for (const sql of digestMigration.split(';').filter(part => part.trim())) await db.$executeRawUnsafe(sql);
    await run(db);
  } finally {
    try {
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_digests');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_notes');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_daily_stats');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_context_summaries');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_chat_messages');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_member_profiles');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS ai_member_extractions');
      await db.$executeRawUnsafe("DELETE FROM bots WHERE id IN ('one', 'two')");
    } finally {
      await db.$disconnect();
    }
  }
}

function privacyRuntime(db: PrismaClient) {
  const empty = { count: async () => 0, deleteMany: () => db.$executeRaw`SELECT 1` };
  const prisma = {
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
  return new PrivacyRuntime(prisma, {} as never, { register() {} } as never);
}

test('privacy counts and deletes member profiles and context across this bot, including deferred extraction', async () => {
  await withMemory(async db => {
    const runtime = privacyRuntime(db);
    const members = new MemberMemory(db as PrismaService);
    const context = new ChatContext(db as PrismaService);
    const scope = { botId: 'one', userId: '5' };
    const seen = [
      { ...scope, chatId: '-100' },
      { ...scope, chatId: '-200' },
      { ...scope, botId: 'two', chatId: '-100' },
      { ...scope, userId: '6', chatId: '-100' },
    ];
    const identity = { displayName: 'Ирина', username: null };
    await db.aiMemberProfile.createMany({ data: seen.map(key => ({
      ...key, ...identity, createdAt: '2026-01-01', updatedAt: '2026-01-01',
    })) });
    await db.aiChatMessage.createMany({ data: seen.map((key, index) => ({
      ...key, messageId: index + 1, authorName: 'Ирина', text: 'Текст', createdAt: '2026-01-01',
    })) });
    const before = await runtime['collectSummary']('one', 5);
    expect(before).toContain('<b>AI member profiles</b>: 2');
    expect(before).toContain('<b>AI group chat context</b>: 2 message(s)');

    let calls = 0;
    const arrived = memberMemoryTime();
    const job = members.schedule(seen[0], identity, 'Я работаю в Godot', true, arrived, async () => {
      calls++;
      return '{"address_as":null,"add":["Godot"],"remove":[],"forget_all":false}';
    });
    await runtime['deleteUserData']('one', 5);
    job?.release();
    await job?.done;
    await context.record({ botId: 'one', chatId: '-100', threadId: 0 }, 20,
      { message_id: 50, date: 1 }, 5, 'Ирина', 'Предыдущее сообщение', arrived);

    expect(calls).toBe(0);
    expect(await runtime['collectSummary']('one', 5)).toBeNull();
    expect(await db.aiMemberProfile.count()).toBe(2);
    expect(await db.aiChatMessage.count()).toBe(2);
    expect(await db.aiMemberProfile.count({ where: { botId: 'two', userId: '5' } })).toBe(1);
    expect(await db.aiChatMessage.count({ where: { botId: 'one', userId: '6' } })).toBe(1);
  });
});

test('privacy shows and removes game-only data across topics for this bot and member', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ai-privacy-erasure-'));
  const originalDir = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  try {
    await withMemory(async db => {
      const runtime = privacyRuntime(db);
      const state = { history: [], requirements: [], message: 1 };
      const first = new GameMemory('one', '-100', 0, 5);
      const second = new GameMemory('one', '-200', 20, 5);
      const otherBot = new GameMemory('two', '-100', 0, 5);
      const otherUser = new GameMemory('one', '-100', 0, 6);
      await Promise.all([first, second, otherBot, otherUser].map(memory => memory.save(state)));

      expect(await runtime['collectSummary']('one', 5)).toContain('<b>AI game conversations</b>: 2');
      await runtime['deleteUserData']('one', 5);
      expect(await first.read()).toBeUndefined();
      expect(await second.read()).toBeUndefined();
      expect(await otherBot.read()).toEqual(state);
      expect(await otherUser.read()).toEqual(state);
      expect(await runtime['collectSummary']('one', 5)).toBeNull();
    });
  } finally {
    if (originalDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDir;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('retention prunes AI group context with the configured history cutoff and honors zero', async () => {
  await withMemory(async db => {
    const cutoffs: string[] = [];
    const empty = { deleteMany: async () => ({ count: 0 }) };
    const prisma = {
      aiChatMessage: db.aiChatMessage,
      aiContextSummary: db.aiContextSummary,
      aiDailyStat: db.aiDailyStat,
      aiDailyNote: db.aiDailyNote,
      aiDailyDigest: db.aiDailyDigest,
      aiMemberExtraction: db.aiMemberExtraction,
      aiChatHistory: {
        deleteMany: async ({ where }: { where: { createdAt: { lt: string } } }) => {
          cutoffs.push(where.createdAt.lt);
          return { count: 0 };
        },
      },
      supportMessage: empty,
      securityLog: empty,
      miniAppOrder: empty,
      link: empty,
      healthEvent: empty,
      broadcast: empty,
      session: empty,
      flowState: empty,
      botSetting: { findMany: async () => [] },
    } as unknown as PrismaService;
    const savedDays = process.env.RETENTION_AI_CHAT_DAYS;
    const savedBackup = process.env.DISABLE_NIGHTLY_BACKUP;
    const retention = new RetentionService(prisma, {} as never);
    try {
      process.env.DISABLE_NIGHTLY_BACKUP = '1';
      process.env.RETENTION_AI_CHAT_DAYS = '0';
      const old = '2000-01-01T00:00:00.000Z';
      const fresh = new Date().toISOString();
      await db.aiChatMessage.createMany({ data: [old, fresh].map((createdAt, i) => ({
        botId: 'one', chatId: '-100', userId: '5', messageId: i + 1, authorName: 'Ирина', text: 'Текст', createdAt,
      })) });
      await db.aiMemberExtraction.createMany({ data: [
        { botId: 'one', memberKey: 'expired', updatedAt: 0 },
        { botId: 'one', memberKey: 'erased', updatedAt: 1, deletedAt: 1 },
        { botId: 'one', memberKey: 'current', updatedAt: memberMemoryTime() },
      ] });

      await retention['runOnce']();
      expect(cutoffs).toEqual([]);
      expect(await db.aiChatMessage.count()).toBe(2);
      expect((await db.aiMemberExtraction.findMany({ orderBy: { memberKey: 'asc' } })).map(row => row.memberKey))
        .toEqual(['current', 'erased']);

      process.env.RETENTION_AI_CHAT_DAYS = '1';
      await retention['runOnce']();
      expect(cutoffs).toHaveLength(1);
      expect(Date.parse(cutoffs[0])).toBeLessThan(Date.parse(fresh));
      expect(Date.parse(cutoffs[0])).toBeGreaterThan(Date.parse(old));
      expect(await db.aiChatMessage.findMany({ select: { createdAt: true } })).toEqual([{ createdAt: fresh }]);
    } finally {
      retention.onApplicationShutdown();
      if (savedDays === undefined) delete process.env.RETENTION_AI_CHAT_DAYS;
      else process.env.RETENTION_AI_CHAT_DAYS = savedDays;
      if (savedBackup === undefined) delete process.env.DISABLE_NIGHTLY_BACKUP;
      else process.env.DISABLE_NIGHTLY_BACKUP = savedBackup;
    }
  });
});
