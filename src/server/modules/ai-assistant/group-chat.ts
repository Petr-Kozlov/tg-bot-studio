import { GROUP_AI_LIMIT_DEFAULTS } from '../../bot-engine/module-registry';
import { Logger } from '@nestjs/common';
import { InputFile, type Bot } from 'grammy';
import { chatContextLimit, chatThreadId, telegramDisplayName, type ChatContext } from './chat-context';
import { CHAT_SUMMARY_HARD_EXTRA, type ContextSummary } from './context-summary';
import type { DailyDigest } from './daily-digest';
import { explicitMemory, memberMemoryTime, parseProfileRequest, type MemberMemory } from './member-memory';
import { applyDocumentEdits, DocumentError, readSourceDocument, type SourceDocument } from './source-document';
import { GameMemory, gameEdit, specificGameEdit } from './game-memory';
import { telegramParts } from './telegram-parts';
import { asksForGame, generatedFile } from './generated-file';
import { publishGame } from './ai-games.controller';
import { profileQuestion, type ProfileIdentity } from './ai-assistant.service';
import type { AiAssistantService, AiConfig, ChatMessage } from './ai-assistant.service';

/** Register group replies, member memory and the bounded chat transcript. */
export function registerGroupChat(
  bot: Bot,
  chat: string | undefined,
  config: AiConfig,
  ai: Pick<AiAssistantService, 'groupAnswer' | 'postComment' | 'isConfigured' | 'spontaneousAvailable'> &
    Partial<Pick<AiAssistantService, 'usernameCandidate' | 'extractProfile' | 'summarizeContext'>>,
  botId: string,
  stores?: { members: MemberMemory; context: ChatContext; summaries?: ContextSummary; digest?: DailyDigest },
) {
  if (!chat) return;
  const scope = { botId, chatId: chat };
  const limit = chatContextLimit(config.chatContextMessages);
  const raw = config.rawMode === true;
  const summarize = stores?.summaries && !raw && config.provider !== 'gemini' && ai.isConfigured(config)
    ? ai.summarizeContext?.bind(ai)
    : undefined;
  const chatSummaryHook = !raw && limit && config.chatSummary === true && summarize && stores?.summaries
    ? {
        maxRows: limit + CHAT_SUMMARY_HARD_EXTRA,
        afterRecord: (thread: { botId: string; chatId: string; threadId: number }) => {
          void stores.summaries!.scheduleChatCompression(
            thread,
            limit,
            (prompt, input) => summarize(config, prompt, input),
            undefined,
            config.dailyDigestTimezone,
          );
        },
      }
    : undefined;
  const dailyStatsHook = !raw && config.dailyDigest === true && stores?.digest
    ? (message: Parameters<DailyDigest['recordMessage']>[1], from: Parameters<DailyDigest['recordMessage']>[2], receivedAt: number) =>
        stores.digest!.recordMessage(scope, message, from, config.dailyDigestTimezone, receivedAt)
    : undefined;
  const moderation = stores?.context.watch(bot, scope, raw ? null : limit, chatSummaryHook, dailyStatsHook);
  const memberKey = (userId: number) => ({ ...scope, userId: String(userId) });

  if (stores) {
    bot.command(['me', 'forget'], async (ctx, next) => {
      try {
        const msg = ctx.message;
        if (!msg || String(ctx.chat?.id) !== chat || !ctx.from || ctx.from.is_bot || msg.sender_chat) return;
        const key = memberKey(ctx.from.id);
        const forget = /^\/forget(?:@|\s|$)/iu.test(msg.text);
        let text: string;
        try {
          if (forget) {
            await stores.members.forgetFromGroup(key);
            text = 'Данные удалены.';
          } else {
            const profile = await stores.members.read(key);
            const lines = [
              profile?.addressAs && 'Обращение: ' + profile.addressAs,
              ...(profile?.facts.map(fact => '• ' + fact) ?? []),
            ].filter(Boolean);
            text = lines.length ? lines.join('\n') : 'В твоём профиле пока ничего нет.';
          }
        } catch {
          Logger.warn('Unable to access AI member profile', 'AiAssistantRuntime');
          text = 'Сейчас профиль недоступен.';
        }
        if (!forget) {
          try {
            await ctx.api.sendMessage(ctx.from.id, text);
            return;
          } catch {
            text = 'Открой личку со мной и нажми /start, потом повтори /me здесь — пришлю, что о тебе помню.';
          }
        }
        await ctx.reply(text, {
          reply_parameters: { message_id: msg.message_id },
          ...(msg.is_topic_message ? { message_thread_id: msg.message_thread_id } : {}),
        });
      } finally {
        await next();
      }
    });
  }

  const replies = new Map<number, { time: number; history: ChatMessage[]; author: { userId: string; receivedAt: number } | null }>();
  const historyDeletedAt = (userId: string) => stores?.members.historyDeletedAt(botId, userId) ?? 0;
  const requestLimit = config.groupRequestLimit ?? GROUP_AI_LIMIT_DEFAULTS.groupRequestLimit;
  const windowMs = (config.groupWindowMinutes ?? GROUP_AI_LIMIT_DEFAULTS.groupWindowMinutes) * 60_000;
  const usage = new Map<number, number[]>();
  if (config.commentChannelPosts) {
    bot.on('message', async (ctx, next) => {
      const m = ctx.message;
      try {
        if (
          String(ctx.chat.id) !== chat ||
          !m.is_automatic_forward ||
          m.sender_chat?.type !== 'channel' ||
          !ai.isConfigured(config)
        )
          return;
        const origin = m.forward_origin;
        const postId =
          origin?.type === 'channel' && origin.chat.id === m.sender_chat.id
            ? origin.message_id
            : m.message_id;
        const key =
          m.sender_chat.id +
          '/' +
          (m.media_group_id ? 'album:' + m.media_group_id : 'post:' + postId);
        const media = m.photo
          ? 'Фото'
          : m.video
            ? 'Видео'
            : m.poll
              ? 'Опрос'
              : m.animation
                ? 'Анимация'
                : m.document
                  ? 'Документ'
                  : m.audio
                    ? 'Аудио'
                    : m.voice
                      ? 'Голосовое сообщение'
                      : m.sticker
                        ? 'Стикер'
                        : '';
        const post = (m.text || m.caption || m.poll?.question || media).trim().slice(0, 3600);
        if (!post) return;
        const content = await ai.postComment(config, post, {
          bot: botId,
          chat,
          user: m.sender_chat.id,
          message: m.message_id,
          postKey: key,
        });
        const comment = content.trim().slice(0, 800);
        if (!comment) return;
        const [part] = telegramParts(comment);
        if (!part) return;
        const sent = await ctx.reply(part.text, { entities: part.entities, reply_parameters: { message_id: m.message_id } });
        if (replies.size >= 256) replies.delete(replies.keys().next().value!);
        replies.set(sent.message_id, {
          time: Date.now(),
          author: null,
          history: [
            { role: 'user', content: post.slice(0, 1600) },
            { role: 'assistant', content: comment },
          ],
        });
      } catch {
        Logger.warn('Unable to comment on a linked channel post', 'AiAssistantRuntime');
      } finally {
        await next();
      }
    });
  }
  bot.on('message', async (ctx, next) => {
    let unlock: (() => void) | undefined;
    let releaseExtraction: ((allowed: boolean) => void) | undefined;
    const msg = ctx.message;
    const receivedAt = memberMemoryTime();
    const threadId = msg.message_thread_id ?? 0;
    let applyAddress: (() => Promise<void>) | undefined;
    try {
      const body = msg.text ?? msg.caption ?? '';
      const entities = msg.entities ?? msg.caption_entities;
      if (
        String(ctx.chat.id) !== chat ||
        msg.sender_chat ||
        !ctx.from ||
        ctx.from.is_bot ||
        body.startsWith('/') ||
        entities?.some(e => e.type === 'bot_command' && e.offset === 0)
      ) return;

      const key = memberKey(ctx.from.id);
      const identity = { displayName: telegramDisplayName(ctx.from), username: ctx.from.username ?? null };
      const mention = entities?.find(
        (e) => e.type === 'text_mention'
          ? e.user.id === ctx.me.id
          : e.type === 'mention' &&
            body.slice(e.offset, e.offset + e.length).toLowerCase() ===
              '@' + ctx.me.username.toLowerCase(),
      );
      const addressed = !!mention || msg.reply_to_message?.from?.id === ctx.me.id;
      const text = (
        mention
          ? body.slice(0, mention.offset) + body.slice(mention.offset + mention.length)
          : body
      ).trim();
      const options = {
        reply_parameters: { message_id: msg.message_id },
        ...(msg.is_topic_message ? { message_thread_id: msg.message_thread_id } : {}),
      };
      const sendText = (content: string, entities?: NonNullable<typeof msg.entities>) =>
        ctx.reply(content, { ...options, entities });

      const request = addressed && stores && !msg.forward_origin ? parseProfileRequest(text) : null;
      if (stores && request) {
        if ('forget' in request) {
          let confirmation = 'Данные удалены.';
          try {
            await stores.members.forgetFromGroup(key);
          } catch {
            Logger.warn('Unable to erase AI member data', 'AiAssistantRuntime');
            confirmation = 'Сейчас данные недоступны.';
          }
          await ctx.reply(confirmation, options);
          return;
        }
        if (!raw && config.memberMemory === true) {
          applyAddress = async () => {
            let confirmation = 'Так не запомню';
            if (!request.addressAs) moderation?.skipRecording(msg);
            else {
              try {
                if (!(await stores.members.setAddress(key, identity, request.addressAs, receivedAt))) return;
                confirmation = 'Буду обращаться к тебе так: ' + request.addressAs + '.';
              } catch {
                Logger.warn('Unable to update AI member profile', 'AiAssistantRuntime');
                confirmation = 'Сейчас профиль недоступен.';
              }
            }
            await ctx.reply(confirmation, options);
          };
          return;
        }
      }

      if (!ai.isConfigured(config)) return;
      const extractProfile = stores && config.memberMemory === true && !raw &&
        config.provider !== 'gemini' && !msg.forward_origin && text ? ai.extractProfile?.bind(ai) : undefined;
      const now = Date.now(),
        cutoff = now - 3600000;
      const botReply = msg.reply_to_message?.from?.id === ctx.me.id ? msg.reply_to_message : undefined;
      const parent = botReply && replies.get(botReply.message_id);
      const foreignReply = !!parent?.author && parent.author.userId !== key.userId;
      const memory = config.gameModel
        ? new GameMemory(botId, chat, threadId, ctx.from.id, async () => historyDeletedAt(key.userId))
        : undefined;
      const edit = gameEdit.test(body);
      const possibleFollowup = !msg.reply_to_message && !msg.external_reply && edit && specificGameEdit.test(body);
      if (addressed || possibleFollowup) unlock = await memory?.lock();
      const prior = addressed || possibleFollowup ? await memory?.read() : undefined;
      const saved = foreignReply ? undefined : prior;
      const deletedAt = botReply ? await historyDeletedAt(key.userId) : 0;
      const erasedReply = !!botReply && !!deletedAt && (
        botReply.date * 1000 < deletedAt || !!parent?.author && parent.author.receivedAt <= deletedAt
      );
      const ignoreReply = foreignReply || erasedReply;
      const followup = possibleFollowup && !!saved?.game;
      const history = parent && !ignoreReply && parent.time > cutoff ? parent.history : (addressed || followup ? saved?.history ?? [] : []);
      const source = ignoreReply ? undefined : msg.reply_to_message;
      const quote = ignoreReply ? undefined : msg.quote;
      const document = msg.document ?? source?.document;
      const replyToBotFile = source?.from?.id === ctx.me.id && !!source.document;
      const memoryRequest = addressed && !!stores && explicitMemory.test(text);
      const spontaneous = !mention && !(memory && addressed) && !followup && !history.length && !ignoreReply && !replyToBotFile && !memoryRequest;
      const photos = msg.photo ?? source?.photo;
      const canReply = (msg.text || msg.photo || msg.document) && (text || photos?.length);
      if ((!spontaneous && canReply) || (addressed && extractProfile)) {
        const usageCutoff = now - windowMs;
        for (const [id, times] of usage) if (times[times.length - 1] <= usageCutoff) usage.delete(id);
        const times = (usage.get(ctx.from.id) ?? []).filter((t) => t > usageCutoff);
        if (times.length >= requestLimit) return;
        usage.set(ctx.from.id, [...times, now]);
      }
      if (stores && extractProfile) {
        releaseExtraction = stores.members.schedule(key, identity, text, addressed, receivedAt,
          (prompt, input) => extractProfile(config, prompt, input))?.release;
      }
      if (!canReply) return;
      if (
        spontaneous && (
          !config.spontaneousReplies || msg.reply_to_message || msg.external_reply || msg.document ||
          entities?.some(e => ['mention', 'text_mention', 'bot_command'].includes(e.type)) ||
          (msg.photo?.length ? config.spontaneousPhotos !== true || msg.has_media_spoiler === true : !msg.text || msg.text.trim().length < 15)
        )
      ) return;
      const original = !history.length && (source?.text || source?.caption);
      const content = [
        original && 'Исходное сообщение: ' + original.slice(0, 2000),
        quote?.text && 'Выделенная цитата: ' + quote.text.slice(0, 1000),
        (original || quote ? 'Вопрос участника: ' : '') +
          (text.slice(0, 4096) || (spontaneous ? 'Участник поделился фото без подписи.' : 'Что на картинке?')),
      ].filter(Boolean).join('\n');
      const turns: ChatMessage[] = [...history, { role: 'user', content }];
      const editingSaved = !document && !photos?.length && saved?.game && edit && !asksForGame(text);
      let attachment: SourceDocument | undefined = editingSaved ? saved.game : undefined;
      if (editingSaved && saved.requirements.length) turns.splice(0, 0, { role: 'user', content: 'Ранее запрошенные свойства игры: ' + saved.requirements.join('; ') });
      let answer: string;
      try {
        if (spontaneous && !(await ai.spontaneousAvailable(botId, chat, config.spontaneousPerHour))) return;
        let image: string | undefined;
        if (document) {
          const ownGame = !msg.document && replyToBotFile && source?.reply_markup?.inline_keyboard.flat().some(button =>
            'url' in button && button.url.startsWith(config.gameOrigin + '/api/ai-games/'));
          attachment = await readSourceDocument(bot, document, !!ownGame);
        }
        if (!document && photos?.length) {
          if (!config.visionModel?.trim() && config.provider !== 'groq' || config.provider === 'gemini') {
            if (!spontaneous) await sendText('Для этого чата ещё не настроен разбор фотографий.');
            return;
          }
          const photo = [...photos].reverse().find(p => p.width <= 1600 && (p.file_size ?? 0) <= 4_000_000) ?? photos[0];
          const file = await bot.api.getFile(photo.file_id);
          if (!file.file_path || (file.file_size ?? 0) > 4_000_000) throw Error('Invalid photo');
          const result = await fetch('https://api.telegram.org/file/bot' + bot.token + '/' + file.file_path,
            { signal: AbortSignal.timeout(10000), redirect: 'error' });
          if (!result.ok) throw Error('Photo download failed');
          const bytes = Buffer.from(await result.arrayBuffer());
          if (!bytes.length || bytes.length > 4_000_000) throw Error('Invalid photo size');
          image = 'data:image/jpeg;base64,' + bytes.toString('base64');
        }
        const member = spontaneous ? null : await bot.api.getChatMember(ctx.chat.id, ctx.from.id).catch(() => null);
        const identity = (u: ProfileIdentity): ProfileIdentity => ({ id: u.id, first_name: u.first_name, last_name: u.last_name, username: u.username });
        let subject = ctx.from;
        let birthdate: string | undefined;
        let unresolved = false;
        if (!spontaneous && profileQuestion.test(text) && !attachment && !image) {
          const target = (msg.entities ?? msg.caption_entities ?? []).find(e =>
            (e.type === 'text_mention' || e.type === 'mention') && e.offset !== mention?.offset);
          const self = /(?:у меня|мне|мой|моя|моё|мои|когда я|меня зовут|меня по)/iu.test(text);
          if (target?.type === 'text_mention') subject = target.user;
          else if (target?.type === 'mention') {
            const handle = body.slice(target.offset + 1, target.offset + target.length).toLowerCase();
            const known = [ctx.from, source?.from].find(u => u?.username?.toLowerCase() === handle);
            const candidate = known?.id ?? await ai.usernameCandidate?.(botId, handle);
            const verified = candidate ? await bot.api.getChatMember(ctx.chat.id, candidate).catch(() => null) : null;
            if (known) subject = known;
            else if (verified && verified.status !== 'left' && verified.status !== 'kicked' && verified.user.username?.toLowerCase() === handle) subject = verified.user;
            else unresolved = true;
          } else if (!self && source?.from && source.from.id !== ctx.me.id && !source.sender_chat) subject = source.from;
          else if (!self && /у\s+[\p{L}]+|его рейтинг|её рейтинг|автора|этого участника/iu.test(text)) unresolved = true;
          if (!unresolved && self && subject.id === ctx.from.id && /рождени|рождень|родил|birthday/iu.test(text)) {
            const full = await bot.api.getChat(subject.id).catch(() => null);
            const date = full?.type === 'private' ? full.birthdate : undefined;
            if (date) birthdate = [date.day, date.month, date.year].filter(Boolean).join('.');
          }
        }
        const [memberProfile, chatContext, chatSummary, conversationSummary] = stores && !raw
          ? await Promise.all([
              config.memberMemory === true ? stores.members.read(key).catch(() => {
                Logger.warn('Unable to read AI member profile', 'AiAssistantRuntime');
                return null;
              }) : undefined,
              limit ? stores.context.recent({ ...scope, threadId: chatThreadId(msg) }, msg.message_id, limit) : undefined,
              config.chatSummary === true && stores.summaries
                ? stores.summaries.readChatSummary({ ...scope, threadId: chatThreadId(msg) })
                : undefined,
              config.conversationSummary === true && !spontaneous && stores.summaries
                ? stores.summaries.readConversationSummary({ ...scope, threadId, userId: key.userId })
                : undefined,
            ])
          : [];
        answer = (
          await ai.groupAnswer(config, turns, {
            bot: botId,
            chat,
            user: ctx.from.id, sender: identity(ctx.from), subject: identity(subject), birthdate, unresolved,
            message: msg.message_id,
            memberProfile, chatContext, chatSummary, conversationSummary,
            memberStatus: member?.status,
            memberTag: msg.sender_tag || (member && 'custom_title' in member ? member.custom_title : undefined),
            ...(spontaneous ? { spontaneous: true, perHour: config.spontaneousPerHour } : {}),
          }, image, attachment)
        ).trim();
      } catch (error) {
        if (!spontaneous) await sendText(error instanceof DocumentError ? error.message : 'Сейчас не получается ответить. Попробуй чуть позже.');
        return;
      }
      if (!answer || await historyDeletedAt(key.userId) >= receivedAt) return;
      let file;
      try {
        if (attachment && /^(?:GAME|FILE):/.test(answer)) {
          if (!attachment.game) throw Error('Expected edits');
          file = generatedFile(answer, true);
          if (!file?.game || Buffer.byteLength(file.content) > 65536) throw Error('Invalid game revision');
          file.name = attachment.name;
        } else {
          file = attachment ? applyDocumentEdits(attachment, answer) : spontaneous ? null : generatedFile(answer, asksForGame(text));
        }
      } catch {
        Logger.warn({ event: 'game-file-validation', bot: botId, message: msg.message_id, editing: !!attachment, bytes: Buffer.byteLength(answer) }, 'AiAssistantRuntime');
        await sendText(attachment ? 'Не удалось однозначно применить правку. Исходник сохранён. Попробуй попросить одно изменение за раз.' : 'Файл получился неполным. Попробуй запросить более короткую версию.');
        return;
      }
      let playUrl: string | undefined;
      if (file?.game && config.gameOrigin) {
        try {
          playUrl = await publishGame(file.content, config.gameOrigin);
        } catch {
          Logger.warn('Unable to publish generated game', 'AiAssistantRuntime');
        }
      }
      const responseIds: number[] = [];
      if (file) {
        const response = await ctx.replyWithDocument(new InputFile(Buffer.from(file.content), file.name), {
            ...options,
            ...(playUrl ? { reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', url: playUrl }]] } } : {}),
          });
        responseIds.push(response.message_id);
      } else {
        for (const part of telegramParts(answer)) {
          const response = await sendText(part.text, part.entities);
          responseIds.push(response.message_id);
        }
      }
      const depth = Math.max(1, Math.min(8, config.historyLimit || 2));
      const chain: ChatMessage[] = [
        ...turns,
        { role: 'assistant', content: file ? 'Выдан файл ' + file.name : answer.slice(0, 1600) },
      ];
      const trimmed = chain.length > 2 * depth ? chain.slice(0, chain.length - 2 * depth) : [];
      let canSummarizeConversation = false;
      if (memory && !spontaneous) {
        if (!prior || prior.message < msg.message_id) {
          const requirements = file?.game ? [...(attachment?.game ? saved?.requirements ?? [] : []), text.slice(0, 500)].slice(-8) : prior?.requirements ?? [];
          await memory.save({ history: chain.slice(-2 * depth), requirements, game: file?.game ? file : prior?.game, message: msg.message_id, receivedAt });
          canSummarizeConversation = true;
        }
      } else if (!spontaneous) {
        canSummarizeConversation = true;
      }
      if (canSummarizeConversation && !raw && config.conversationSummary === true && summarize && stores?.summaries) {
        void stores.summaries.scheduleConversationCompression(
          { ...scope, threadId, userId: key.userId },
          trimmed,
          (prompt, input) => summarize(config, prompt, input),
          receivedAt,
        );
      }
      for (const [id, value] of replies) if (value.time <= cutoff) replies.delete(id);
      if (replies.size >= 256) replies.delete(replies.keys().next().value!);
      for (const id of responseIds) replies.set(id, { time: now, history: chain.slice(-2 * depth), author: { userId: key.userId, receivedAt } });
    } finally {
      unlock?.();
      let allowed = false;
      try {
        await next();
        allowed = !moderation?.wasDeleted(msg.message_id);
        if (allowed) await applyAddress?.();
      } finally {
        releaseExtraction?.(allowed);
      }
    }
  });
}
