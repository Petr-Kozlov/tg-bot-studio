import { expect, test, spyOn } from 'bun:test';
import { Bot } from 'grammy';
import { registerGroupChat } from '../modules/ai-assistant/group-chat';
import type { AiConfig, ChatMessage } from '../modules/ai-assistant/ai-assistant.service';

test.each([[undefined, undefined, 100, 30], [3, 7, 3, 7]] as const)(
  'limits direct group turns per user (limit %s, minutes %s)', async (groupRequestLimit, groupWindowMinutes, limit, minutes) => {
  const bot = new Bot('42:test', {
    botInfo: { id: 42, is_bot: true, username: 'GameDevBot', first_name: 'Bot' } as never,
  });
  let configured = false,
    id = 1;
  const history: ChatMessage[][] = [],
    sent: { message_id: number; chat_id: number; reply_parameters: { message_id: number } }[] = [];
  bot.api.config.use(async (_prev, _method, payload) => {
    if (_method === 'getChatMember') return { ok: true, result: { status: 'member' } } as never;
    const msg = { ...payload, message_id: 300 + sent.length } as (typeof sent)[number];
    sent.push(msg);
    return { ok: true, result: msg } as never;
  });
  registerGroupChat(
    bot,
    '-100',
    { historyLimit: 2, groupRequestLimit, groupWindowMinutes } as AiConfig,
    {
      postComment: async () => {
        throw Error('unexpected channel comment');
      },
      isConfigured: () => configured,
      spontaneousAvailable: async () => false,
      groupAnswer: async (_cfg, turns, actor) => {
        expect(actor.chat).toBe('-100');
        expect(actor.user).toBeGreaterThan(0);
        history.push(turns);
        return 'Короткий ответ';
      },
    },
    'bot',
  );
  async function message(text: string, chat = -100, reply?: number, actor = 5) {
    const user = { is_bot: false, id: actor, first_name: 'Участник' };
    const info = { type: chat > 0 ? 'private' : 'supergroup', id: chat };
    const tag = text.indexOf('@GameDevBot');
    await bot.handleUpdate({
      update_id: ++id,
      message: {
        date: 1,
        message_id: id,
        chat: info,
        from: user,
        text,
        entities: tag < 0 ? [] : [{ type: 'mention', offset: tag, length: 11 }],
        ...(reply
          ? {
              reply_to_message: {
                chat: info,
                date: 1,
                message_id: reply,
                from: bot.botInfo,
                text: 'Сообщение бота',
              },
            }
          : {}),
      },
    } as never);
  }
  await message('@GameDevBot привет');
  configured = true;
  await message('@GameDevBot привет', 5);
  await message('@GameDevBot привет', -200);
  await message('привет');
  await message('/rules @GameDevBot');
  await message('спасибо', -100, 42);
  expect(history).toHaveLength(0);
  const start = Date.now();
  const clock = spyOn(Date, 'now').mockReturnValue(start);
  try {
    await message('@GameDevBot привет');
    expect(history[0]).toEqual([{ role: 'user', content: 'привет' }]);
    expect(sent[0].reply_parameters.message_id).toBe(id);
    await message('ещё идею', -100, sent[0].message_id);
    expect(history[1].map((m) => m.content)).toEqual(['привет', 'Короткий ответ', 'ещё идею']);
    for (let i = 0; i < limit; i++) await message('@GameDevBot новая тема');
    expect(history).toHaveLength(limit);
    expect(history[2]).toHaveLength(1);
    await message('@GameDevBot другая тема', -100, undefined, 6);
    expect(history).toHaveLength(limit + 1);
    clock.mockReturnValue(start + minutes * 60_000 - 1);
    await message('@GameDevBot ещё вопрос');
    expect(history).toHaveLength(limit + 1);
    clock.mockReturnValue(start + minutes * 60_000);
    await message('@GameDevBot ещё вопрос');
    expect(history).toHaveLength(limit + 2);
  } finally {
    clock.mockRestore();
  }
});

test('comments on an automatic channel copy in its discussion thread, skips manual forwards and edits', async () => {
  const bot = new Bot('42:test', {
    botInfo: { id: 42, is_bot: true, username: 'GameDevBot', first_name: 'Bot' } as never,
  });
  const seen = new Set<string>(),
    sent: number[] = [];
  bot.api.config.use(async (_, method, p) => {
    if (method === 'sendMessage')
      sent.push((p as { reply_parameters: { message_id: number } }).reply_parameters.message_id);
    return { ok: true, result: { message_id: 200 + sent.length } } as never;
  });
  registerGroupChat(
    bot,
    '-100',
    { commentChannelPosts: true } as AiConfig,
    {
      isConfigured: () => true,
      spontaneousAvailable: async () => false,
      groupAnswer: async () => {
        throw Error('Unexpected group turn');
      },
      postComment: async (_, text, actor) => {
        expect(text).toBeTruthy();
        if (seen.has(actor.postKey)) return '';
        seen.add(actor.postKey);
        return 'Комментарий';
      },
    },
    'bot',
  );
  const channel = { id: -200, type: 'channel' },
    msg = {
      chat: { id: -100, type: 'supergroup' },
      sender_chat: channel,
      is_automatic_forward: true,
      message_id: 15,
      date: 1,
      forward_origin: { type: 'channel', chat: channel, message_id: 7, date: 1 },
      photo: [{}],
      caption: 'Студия Unibox',
      media_group_id: '1000',
    };
  for (const [index, update] of [
    { message: { ...msg, is_automatic_forward: false } },
    { edited_message: msg },
    { channel_post: msg },
    { message: msg },
    { message: { ...msg, message_id: 16, caption: undefined } },
    { message: { ...msg, chat: { id: -150, type: 'supergroup' } } },
  ].entries()) {
    await bot.handleUpdate({ update_id: index + 1, ...update } as never);
  }
  expect(sent).toEqual([15]);
  expect([...seen]).toEqual(['-200/album:1000']);
});

test('sends the replied-to text and quote, and reads direct and quoted photos only when addressed', async () => {
  const bot = new Bot('42:test', {
    botInfo: { id: 42, is_bot: true, username: 'GameDevBot', first_name: 'Bot' } as never,
  });
  const chat = { id: -100, type: 'supergroup' };
  const base = { chat, date: 1, from: { id: 5, first_name: 'Test', is_bot: false } };
  const mention = [{ type: 'mention', offset: 0, length: 11 }];
  const photo = [{ file_id: 'photo', width: 100, height: 100, file_size: 3 }];
  const inputs: { content: string; image?: string }[] = [];
  const replies: number[] = [];
  bot.api.config.use(async (_, method, payload) => {
    if (method === 'getChatMember') return { ok: true, result: { status: 'member' } } as never;
    if (method === 'getFile') return { ok: true, result: { file_path: 'photos/test.jpg' } } as never;
    replies.push((payload as { reply_parameters: { message_id: number } }).reply_parameters.message_id);
    return { ok: true, result: { message_id: 100 + replies.length } } as never;
  });
  registerGroupChat(bot, '-100', { provider: 'groq' } as AiConfig, {
    isConfigured: () => true,
    spontaneousAvailable: async () => false,
    postComment: async () => '',
    groupAnswer: async (_, turns, _actor, image) => {
      inputs.push({ content: turns[turns.length - 1].content, image });
      return 'Ответ';
    },
  }, 'fixture');
  const before = globalThis.fetch;
  let downloads = 0;
  try {
    globalThis.fetch = Object.assign(async () => { downloads++; return new Response('abc'); }, { preconnect: before.preconnect });
    const question = { text: '@GameDevBot что думаешь?', entities: mention };
    const original = { ...base, message_id: 1 };
    const messages = [
      { ...question, reply_to_message: { ...original, text: 'Портируем игру' }, quote: { text: 'игру' } },
      { photo, caption: '@GameDevBot что тут?', caption_entities: mention },
      { ...question, reply_to_message: { ...original, photo, caption: 'Завтрак' } },
      { photo, caption: 'Фото без запроса' },
    ];
    for (const [i, m] of messages.entries()) {
      await bot.handleUpdate({ update_id: i + 2, message: { ...base, message_id: i + 2, ...m } } as never);
    }
    expect(inputs[0].content).toContain('Исходное сообщение: Портируем игру');
    expect(inputs[0].content).toContain('Выделенная цитата: игру');
    expect(inputs[1].image).toBe('data:image/jpeg;base64,YWJj');
    expect(inputs[2].image).toBe(inputs[1].image);
    expect(inputs[2].content).toContain('Завтрак');
    expect(downloads).toBe(2);
    expect(replies).toEqual([2, 3, 4]);
  } finally {
    globalThis.fetch = before;
  }
});

test('spontaneous selection checks quota before fetching photos and only responds to eligible messages', async () => {
  const bot = new Bot('42:test', {
    botInfo: { id: 42, is_bot: true, username: 'GameDevBot', first_name: 'Bot' } as never,
  });
  let photoLookups = 0;
  let downloads = 0;
  let available = false;
  let quotaChecks = 0;
  bot.api.config.use(async (_, method) => {
    if (method === 'getFile') {
      photoLookups++;
      return { ok: true, result: { file_path: 'photos/test.jpg' } } as never;
    }
    return { ok: true, result: { message_id: 100 } } as never;
  });
  const selected: { message: number; content: string; image?: string }[] = [];
  registerGroupChat(bot, '-100', { provider: 'groq', spontaneousReplies: true, spontaneousPhotos: true, spontaneousPerHour: 3 } as AiConfig, {
    isConfigured: () => true, postComment: async () => '',
    spontaneousAvailable: async (...args) => {
      expect(args).toEqual(['fixture', '-100', 3]);
      quotaChecks++;
      return available;
    },
    groupAnswer: async (_, turns, actor, image) => {
      expect(actor.spontaneous).toBe(true);
      expect(actor.perHour).toBe(3);
      selected.push({ message: actor.message, content: turns[0].content, image });
      return 'Ответ';
    },
  }, 'fixture');
  const original = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(async () => { downloads++; return new Response('abc'); }, { preconnect: original.preconnect });
    const base = { chat: { id: -100, type: 'supergroup' }, date: 1, from: { id: 5, is_bot: false } };
    let id = 0;
    const send = async (variant: object) => {
      id++;
      await bot.handleUpdate({ update_id: id, message: { ...base, message_id: id, ...variant } } as never);
    };
    const text = 'Показал проект!';
    const photo = [{ file_id: 'photo', width: 100, height: 100, file_size: 3 }];
    await send({ photo });
    expect(quotaChecks).toBe(1);
    expect(photoLookups).toBe(0);
    expect(downloads).toBe(0);
    expect(selected).toEqual([]);

    available = true;
    const variants = [
      { text: text.slice(0, 14) }, { text: '/report ' + text },
      { text, reply_to_message: { ...base, message_id: 70, text: 'Предыдущая реплика' } },
      { text, external_reply: { origin: { type: 'hidden_user', date: 1, sender_user_name: 'Другой' } } },
      { document: { file_id: 'document' }, caption: text },
      { text: text + ' @someone', entities: [{ type: 'mention', offset: 16, length: 8 }] },
      { photo, caption: text, caption_entities: [{ type: 'text_mention', offset: 0, length: 7, user: base.from }] },
      { photo, caption: text + ' /help', caption_entities: [{ type: 'bot_command', offset: 16, length: 5 }] },
      { text }, { photo },
    ];
    for (const variant of variants) await send(variant);
    expect(quotaChecks).toBe(3);
    expect(photoLookups).toBe(1);
    expect(downloads).toBe(1);
    expect(selected).toEqual([
      { message: 10, content: text, image: undefined },
      { message: 11, content: 'Участник поделился фото без подписи.', image: 'data:image/jpeg;base64,YWJj' },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
