import 'reflect-metadata';
import { Bot, Context, HttpError, InputFile } from 'grammy';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistIcon } from '../modules/achievements/achievement-icons';
import { test, expect } from 'bun:test';
import { PrismaClient } from '@prisma/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { findModule } from '../bot-engine/module-registry';
import { collection } from '../modules/achievements/achievement.service';
import { AchievementRuntime } from '../modules/achievements/achievement.runtime';
import { SocialRatingRuntime } from '../modules/social-rating/social-rating.runtime';
import { beginUnlockNotices, captureUnlocks, sendUnlockNotices } from '../modules/achievements/unlock-notices';

test('awards one point per giver and original group message; ranks the last 30 days', async () => {
  const priorDataDir = process.env.DATA_DIR;
  const testData = mkdtempSync(join(tmpdir(), 'achievement-photo-'));
  process.env.DATA_DIR = testData;
  const db = new PrismaClient({
    adapter: new PrismaLibSql({ url: 'file::memory:?cache=shared' }),
  });
  try {
    await db.$executeRawUnsafe('CREATE TABLE bots (id TEXT PRIMARY KEY)');
    await db.$executeRawUnsafe("INSERT INTO bots VALUES ('b')");
    const migration =
      readFileSync('prisma/migrations/20261124000000_social_rating/migration.sql', 'utf8') +
      readFileSync(
        'prisma/migrations/20261124010000_rating_message_authors/migration.sql',
        'utf8',
      ) +
      readFileSync(
        'prisma/migrations/20261124020000_social_rating_penalties/migration.sql',
        'utf8',
      );
    for (const sql of migration
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean))
      await db.$executeRawUnsafe(sql);
    const achievementSql = readFileSync(
      'prisma/migrations/20261124030000_chat_achievements/migration.sql',
      'utf8',
    );
    for (const statement of achievementSql
      .split(/;\s*(?=CREATE |INSERT INTO achievement_metrics(?:\(| SELECT)|$)/)
      .filter((s) => s.trim()))
      await db.$executeRawUnsafe(statement);
    const handlers = new Map<string, Function>();
    const register = (name: string | string[], fn: Function) => {
      for (const key of [name].flat()) handlers.set(key, fn);
    };
    const config: Record<string, unknown> = { ...findModule('social-rating')!.defaultConfig, noticeDeleteSeconds: 0 };
    const runtime = new SocialRatingRuntime(
      db as never,
      { isTargeted: async () => true, getEffectiveConfig: async () => config } as never,
      { register() {} } as never,
    );
    const activity = new Map<string, Function>();
    new AchievementRuntime(
      db as never,
      { isTargeted: async () => true, getEffectiveConfig: async () => ({}) } as never,
      { register() {} } as never,
    ).register({
      botId: 'b',
      config: {},
      bot: {
        on: (k: string, v: Function) => activity.set(k, v),
        command() {},
        callbackQuery() {},
      } as never,
    });
    runtime.register({
      botId: 'b',
      config: {},
      bot: { command: register, on: register, callbackQuery: register } as never,
    });
    const out: string[] = [];
    const c = {
      chat: { id: -1, type: 'supergroup' },
      from: { id: 11, first_name: 'Ира', is_bot: false },
      msg: {
        text: 'Спасибо, помогло!',
        reply_to_message: { message_id: 10, from: { id: 22, first_name: 'Маша', is_bot: false } },
      },
      reply: async (t: string) => out.push(t),
    };
    const send = (ctx: unknown) => handlers.get('message:text')!(ctx, async () => {});
    await send({
      ...c,
      reply: (text: string, options: unknown) => {
        expect(options).toEqual({ reply_parameters: { message_id: 10 } });
        return c.reply(text);
      },
    });
    await send(c);
    await send({ ...c, from: c.msg.reply_to_message.from });
    await send({ ...c, msg: { text: 'Спасибо всем' } });
    await send({ ...c, msg: { ...c.msg, text: 'спасибочки' } });
    await send({ ...c, chat: { ...c.chat, type: 'private' } });
    expect(out).toHaveLength(1);
    await send({ ...c, from: { ...c.from, id: 33 }, msg: { ...c.msg, text: 'СПС!' } });
    await send({
      ...c,
      msg: { text: 'Благодарю!', reply_to_message: { ...c.msg.reply_to_message, message_id: 12 } },
    });
    expect(out).toHaveLength(3);
    await handlers.get('rating')!(c);
    expect(out.at(-1)).toBe('Социальный рейтинг · Маша: 3');
    await handlers.get('rating')!({ ...c, msg: {} });
    expect(out.at(-1)).toBe('Социальный рейтинг · Ира: 0');
    await db.socialRatingAward.updateMany({
      where: { messageId: 12 },
      data: { awardedAt: new Date(Date.now() - 31 * 86400000) },
    });
    await handlers.get('toprating')!(c);
    expect(out.at(-1)).toContain('Маша — 2');
    await handlers.get('toprating')!({ ...c, chat: { ...c.chat, id: -2 } });
    expect(out.at(-1)).toContain('Пока нет благодарностей');
    const author = c.msg.reply_to_message.from;
    const chat = c.chat;
    const run = (name: string, update: unknown) =>
      activity.get(name)!(update, () => handlers.get(name)!(update, async () => {}));
    const observe = (message_id: number) =>
      run('message', { chat, msg: { message_id, from: author } });
    const notices: Array<[string, unknown]> = [];
    const react = (message_id: number, id: number, before: string[], after: string[]) => {
      const types = (list: string[]) => list.map((emoji) => ({ type: 'emoji', emoji }));
      return run('message_reaction', {
        chat,
        reply: async (text: string, options: unknown) => notices.push([text, options]),
        messageReaction: {
          chat,
          message_id,
          user: { id, first_name: 'Олег' },
          old_reaction: types(before),
          new_reaction: types(after),
        },
      });
    };
    await observe(10);
    await observe(55);
    await observe(55);
    config.notifyReactionAward = true;
    await react(10, 11, [], ['🙏']); // Already thanked by text.
    await react(55, 22, [], ['🙏']); // Author's own reaction.
    await react(99, 33, [], ['🙏']); // Unknown author.
    await react(55, 33, [], ['👍']);
    expect(await db.socialRatingAward.count()).toBe(3);
    await react(55, 33, [], ['🙏']);
    await react(55, 33, ['🙏'], []);
    await react(55, 33, [], ['🙏']);
    await send({
      ...c,
      from: { ...c.from, id: 33 },
      msg: { ...c.msg, reply_to_message: { ...c.msg.reply_to_message, message_id: 55 } },
    });
    expect(out[0]).toContain('Маша получает +1 к социальному рейтингу! От кого: Ира.');
    expect(notices).toEqual([
      [
        '✨ Маша получает +1 к социальному рейтингу! От кого: Олег.',
        { reply_parameters: { message_id: 55 } },
      ],
    ]);
    config.notifyReactionAward = false;
    expect(await db.socialRatingAward.count()).toBe(4);
    await handlers.get('rating')!(c);
    expect(out.at(-1)).toBe('Социальный рейтинг · Маша: 4');
    await handlers.get('toprating')!(c);
    expect(out.at(-1)).toContain('🥇 Маша — 3');
    Object.assign(config, {
      rankMedals: '🎖️',
      topRow: '{rank} {medal} {name} +{score}',
      topTitle: 'Наши герои',
      reactionEmoji: '👍',
      balanceText: '{name} ★ {score}',
    });
    await react(55, 44, [], ['🙏']);
    await react(55, 44, [], ['👍']);
    expect(notices).toHaveLength(1);
    await handlers.get('rating')!(c);
    expect(out.at(-1)).toBe('Маша ★ 5');
    await handlers.get('toprating')!(c);
    expect(out.at(-1)).toBe('Наши герои\n1 🎖️ Маша +4');
    await db.$executeRaw`INSERT INTO achievements(id,bot_id,chat_id,title,description,kind,threshold) VALUES ('first','b','-1','Первый балл','','rating',5)`;
    const progress = () => collection(db as never, 'b', '-1', '22', false);
    expect((await progress())[0]).toMatchObject({
      value: 5,
      threshold: 5,
      unlocked: expect.any(String),
    });
    const moderate = (cmd: string, reason: string, status: string) =>
      handlers.get(cmd)!({
        ...c,
        msg: { ...c.msg, text: '/' + cmd + ' ' + reason },
        match: reason,
        api: { getChatMember: async () => ({ status }) },
      });
    await moderate('minus', 'причина', 'member');
    await moderate('minus', '', 'administrator');
    expect(await db.socialRatingPenalty.count()).toBe(0);
    Object.assign(config, {
      minusText: '🔻 {name}: {reason}',
      undoMinusText: '✅ {name} — отмена ({reason})',
    });
    await moderate('minus', 'причина', 'administrator');
    expect(out.at(-1)).toBe('🔻 Маша: причина');
    await moderate('minus', 'ещё', 'creator');
    await handlers.get('rating')!(c);
    expect(out.at(-1)).toBe('Маша ★ 4');
    expect((await progress())[0]).toMatchObject({ value: 4, unlocked: expect.any(String) });
    await handlers.get('toprating')!(c);
    expect(out.at(-1)).toContain('Маша +3');
    await moderate('undo_minus', '', 'member');
    expect(await db.socialRatingPenalty.count({ where: { undoneBy: null } })).toBe(1);
    await moderate('undo_minus', '', 'creator');
    expect(out.at(-1)).toBe('✅ Маша — отмена (причина)');
    await moderate('undo_minus', '', 'administrator');
    await handlers.get('rating')!(c);
    expect(out.at(-1)).toBe('Маша ★ 5');
    await run('message', { chat, msg: { message_id: 120, from: author, text: 'Привет' } });
    await run('message', { chat, msg: { message_id: 120, from: author, text: 'Привет' } });
    const metrics = await db.$queryRaw<
      { kind: string; value: bigint }[]
    >`SELECT kind,value FROM achievement_metrics WHERE user_id='22' ORDER BY kind`;
    expect(Object.fromEntries(metrics.map((m) => [m.kind, Number(m.value)]))).toMatchObject({
      messages: 1,
      rating: 5,
      comment: 2,
      helpers: 3,
    });
    const count = await db.$queryRaw<
      { value: bigint }[]
    >`SELECT value FROM achievement_metrics WHERE user_id='33' AND kind='reactions'`;
    expect(Number(count[0].value)).toBe(2);
    const bot = new Bot('42:test', {
      botInfo: { id: 42, is_bot: true, first_name: 'Test', username: 'GameDevChatBot' } as never,
    });
    const output: {
      photo?: unknown;
      text: string;
      ephemeral_message_parameters?: { receiver_user_id: number };
      reply_parameters?: { message_id: number };
      reply_markup?: unknown;
    }[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === 'sendMessage') output.push(payload as (typeof output)[number]);
      if (method === 'sendPhoto' && 'caption' in payload)
        output.push({ ...payload, text: String(payload.caption) } as (typeof output)[number]);
      return { ok: true, result: true as never };
    });
    const achievementSettings = {
      isTargeted: async () => true,
      getEffectiveConfig: async () => ({
        ...findModule('achievements')!.defaultConfig,
        notifyUnlock: true,
        launchUrl: 'https://t.me/GameDevChatBot?startapp',
      }),
    };
    new AchievementRuntime(
      db as never,
      achievementSettings as never,
      { register() {} } as never,
    ).register({ bot, botId: 'b', config: {} });
    new SocialRatingRuntime(
      db as never,
      {
        isTargeted: async () => true,
        getEffectiveConfig: async () => ({ ...config, notifyReactionAward: true }),
      } as never,
      { register() {} } as never,
    ).register({ bot, botId: 'b', config: {} });
    await db.$executeRaw`INSERT INTO achievements(id,bot_id,chat_id,title,description,kind,threshold) VALUES ('new','b','-1','Первая помощь','Помоги участнику','rating',1)`;
    const room = { id: -1, type: 'supergroup' as const, title: 'GameDev' },
      giver = { id: 999, first_name: 'Ира', is_bot: false };
    for (const [i, mode] of ['text', 'reaction'].entries()) {
      if (mode === 'reaction') {
        const bytes = readFileSync('assets/gamedev/achievement-icons/rice-bowl.webp');
        const key = await persistIcon('data:image/webp;base64,' + bytes.toString('base64'));
        await db.$executeRaw`UPDATE achievements SET icon=${key} WHERE id='new'`;
      }
      const person = { id: 800 + i, first_name: 'Автор' + i, is_bot: false },
        message_id = 501 + i;
      const comment = {
        message_id,
        date: 1,
        chat: room,
        from: person,
        text: 'Комментарий',
        message_thread_id: 500,
      };
      await bot.handleUpdate({ update_id: 600 + i, message: comment });
      output.length = 0;
      for (let k = 0; k < 2; k++) {
        const update_id = 610 + i * 2 + k;
        if (mode === 'text')
          await bot.handleUpdate({
            update_id,
            message: {
              ...comment,
              message_id: 700 + k,
              from: giver,
              text: 'Спасибо',
              reply_to_message: { ...comment, reply_to_message: undefined },
            },
          });
        else
          await bot.handleUpdate({
            update_id,
            message_reaction: {
              chat: room,
              date: 1,
              message_id,
              user: giver,
              old_reaction: [],
              new_reaction: [{ type: 'emoji', emoji: '👍' }],
            },
          });
      }
      expect(output.map((x) => x.reply_parameters?.message_id)).toEqual([message_id, message_id]);
      expect(output[0].text).toContain('+1');
      expect(output[0].ephemeral_message_parameters).toBeUndefined();
      expect(output[1].ephemeral_message_parameters).toEqual({ receiver_user_id: person.id });
      expect(output[1].text).toContain(person.first_name + ' открывает ачивку «Первая помощь»');
      expect(output[1].text).toContain('1 из 2');
      if (mode === 'reaction') expect(output[1].photo).toBeInstanceOf(InputFile);
      else expect(output[1].photo).toBeUndefined();
      expect(output[1].reply_markup).toEqual({
        inline_keyboard: [
          [{ text: 'Посмотреть все ачивки', url: 'https://t.me/GameDevChatBot?startapp' }],
        ],
      });
    }
  } finally {
    await db.$disconnect();
    if (priorDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = priorDataDir;
    rmSync(testData, { recursive: true, force: true });
  }
});

test.each([
  ['Bad Request: ephemeral_message_parameters is not supported', 400, 'public'],
  ["Bad Request: can't reply to a regular message with an ephemeral message", 400, 'without reply'],
  ['Forbidden: bot must be an administrator to send ephemeral messages', 403, 'public'],
  ['Bad Request: chat not found', 400, 'public'],
  ['Network request failed', null, 'network'],
] as const)('handles achievement send error %s', async (description, code, result) => {
  const bot = new Bot('42:test', {
    botInfo: { id: 42, is_bot: true, first_name: 'Test', username: 'GameDevChatBot' } as never,
  });
  const ctx = new Context({
    update_id: 1,
    message: {
      message_id: 51,
      chat: { id: -100, type: 'group', title: 'GameDev' },
      date: 1,
      text: 'Спасибо',
      from: { id: 12, is_bot: false, first_name: 'Ира' },
    },
  }, bot.api, bot.botInfo);
  const sends: Record<string, unknown>[] = [];
  const deletions: unknown[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'deleteMessage') {
      deletions.push(payload);
      return { ok: true, result: true } as never;
    }
    expect(String(method)).toBe('sendMessage');
    sends.push(payload);
    if (sends.length === 1) {
      if (code === null) throw new HttpError(description, new Error('Connection reset'));
      return { ok: false, error_code: code, description };
    }
    return { ok: true, result: { message_id: 52 } } as never;
  });
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) => sql[0].includes('MAX(rowid)')
      ? [{ id: 0n }]
      : [{ icon: '', title: 'Первый балл', description: '', user_id: '13', author_name: 'Маша' }],
  };
  const db = {
    $transaction: (work: (client: typeof tx) => unknown) => work(tx),
    $queryRaw: async () => [{ opened: 1n, total: 1n }],
  } as never;
  beginUnlockNotices(ctx, 'b', -100, {
    notifyUnlock: true, unlockText: '{title}', unlockButton: 'Коллекция', noticeDeleteSeconds: 1,
  });
  await captureUnlocks(ctx, db, 50, async () => undefined);
  const sent = sendUnlockNotices(ctx, db);
  if (result === 'network') {
    await expect(sent).rejects.toBeInstanceOf(HttpError);
    expect(sends).toHaveLength(1);
    return;
  }
  await sent;
  expect(sends).toHaveLength(2);
  expect(sends[0]).toMatchObject({
    ephemeral_message_parameters: { receiver_user_id: 13 },
    reply_parameters: { message_id: 50 },
    reply_markup: { inline_keyboard: [[{ text: 'Коллекция', callback_data: 'ach:list' }]] },
  });
  if (result === 'public') {
    expect(sends[1].ephemeral_message_parameters).toBeUndefined();
    expect(sends[1].reply_parameters).toEqual({ message_id: 50 });
  } else {
    expect(sends[1].ephemeral_message_parameters).toEqual({ receiver_user_id: 13 });
    expect(sends[1].reply_parameters).toBeUndefined();
  }
  await new Promise(resolve => setTimeout(resolve, 1100));
  expect(deletions).toEqual(result === 'public' ? [{ chat_id: '-100', message_id: 52 }] : []);
});
