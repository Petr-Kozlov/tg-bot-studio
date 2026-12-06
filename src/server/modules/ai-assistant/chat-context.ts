import { Injectable, Logger } from '@nestjs/common';
import type { Bot } from 'grammy';
import type { Message, User } from 'grammy/types';
import { extractionMemberKey, memberMemoryTime } from './member-memory';
import { PrismaService } from '../../database/prisma.service';

export type ChatContextLine = { authorName: string; text: string };
type ChatScope = { botId: string; chatId: string };
type ThreadScope = ChatScope & { threadId: number };

export function chatThreadId(message: Pick<Message, 'is_topic_message' | 'message_thread_id'>): number {
  return message.is_topic_message === true ? message.message_thread_id ?? 0 : 0;
}

export function chatContextLimit(value: unknown): number {
  const count = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof count === 'number' && Number.isFinite(count)
    ? Math.max(0, Math.min(50, Math.trunc(count)))
    : 0;
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function telegramDisplayName(user: Pick<User, 'first_name' | 'last_name'>): string {
  return oneLine([user.first_name, user.last_name].filter(Boolean).join(' '));
}

export function chatMessageText(message: Message): string {
  return message.text?.trim() || message.caption?.trim() ||
    (message.photo ? '[фото]' : message.document ? '[файл ' + (message.document.file_name || 'без имени') + ']' : '');
}

function isServiceMessage(message: Message): boolean {
  return Boolean(
    message.new_chat_members ||
    message.left_chat_member ||
    message.new_chat_title ||
    message.new_chat_photo ||
    message.delete_chat_photo ||
    message.group_chat_created ||
    message.supergroup_chat_created ||
    message.channel_chat_created ||
    message.pinned_message ||
    message.migrate_to_chat_id ||
    message.migrate_from_chat_id ||
    message.forum_topic_created ||
    message.forum_topic_edited ||
    message.forum_topic_closed ||
    message.forum_topic_reopened ||
    message.message_auto_delete_timer_changed,
  );
}

export function boundedChatContext(messages: ChatContextLine[]): { author: string; text: string }[] {
  const lines: { author: string; text: string }[] = [];
  let length = 2;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { authorName, text } = messages[i];
    const line = { author: oneLine(authorName), text: oneLine(text) };
    length += JSON.stringify(line).length + (lines.length ? 1 : 0);
    if (length > 2500) break;
    lines.push(line);
  }
  return lines.reverse();
}

@Injectable()
export class ChatContext {
  private readonly logger = new Logger(ChatContext.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Persist human messages only after downstream moderation has run. */
  watch(
    bot: Bot,
    scope: ChatScope,
    limit: number | null,
    onRecorded?: { maxRows: number; afterRecord: (thread: ThreadScope) => void },
    onHumanMessage?: (message: Message, from: User, receivedAt: number) => Promise<void> | void,
  ) {
    const active = new Map<number, { deleted: boolean; count: number }>();
    const skipped = new WeakSet<Message>();
    bot.api.config.use(async (previous, method, payload, signal) => {
      const result = await previous(method, payload, signal);
      if (!result.ok || (method !== 'deleteMessage' && method !== 'deleteMessages')) return result;
      const deletion = payload as { chat_id: number | string; message_id?: number; message_ids?: number[] };
      if (String(deletion.chat_id) !== scope.chatId) return result;
      const ids = deletion.message_ids ?? (deletion.message_id === undefined ? [] : [deletion.message_id]);
      for (const id of ids) {
        const entry = active.get(id);
        if (entry) entry.deleted = true;
      }
      await this.remove(scope, ids);
      return result;
    });

    bot.on(['message', 'edited_message'], async (ctx, next) => {
      const message = ctx.msg;
      const from = ctx.from;
      const body = message.text ?? message.caption ?? '';
      const command = body.startsWith('/') ||
        (message.entities ?? message.caption_entities)?.some(e => e.type === 'bot_command' && e.offset === 0);
      if (String(ctx.chat.id) !== scope.chatId || !from || from.is_bot || message.sender_chat ||
        (!ctx.editedMessage && command)) {
        return next();
      }
      const receivedAt = memberMemoryTime();
      const entry = active.get(message.message_id) ?? { deleted: false, count: 0 };
      entry.count++;
      active.set(message.message_id, entry);
      try {
        await next();
        if (entry.deleted) return;
        if (!ctx.editedMessage && onHumanMessage && !isServiceMessage(message)) {
          await Promise.resolve(onHumanMessage(message, from, receivedAt)).catch(() =>
            this.logger.warn('Unable to process AI human message hook'),
          );
        }
        if (skipped.has(message) || !limit || message.forward_origin) return;
        const thread = { ...scope, threadId: chatThreadId(message) };
        const text = chatMessageText(message);
        if (ctx.editedMessage) await this.edit(thread, message.message_id, text);
        else {
          const recorded = await this.record(thread, onRecorded?.maxRows ?? limit, message, from.id, telegramDisplayName(from), text, receivedAt);
          if (recorded && !entry.deleted) onRecorded?.afterRecord(thread);
        }
        if (entry.deleted) await this.remove(scope, [message.message_id]);
      } finally {
        if (--entry.count === 0) active.delete(message.message_id);
      }
    });
    return {
      wasDeleted: (messageId: number) => active.get(messageId)?.deleted === true,
      skipRecording: (message: Message) => skipped.add(message),
    };
  }

  private async edit(scope: ThreadScope, messageId: number, text: string): Promise<void> {
    try {
      await this.prisma.aiChatMessage.updateMany({ where: { ...scope, messageId }, data: { text: text.slice(0, 500) } });
    } catch {
      this.logger.warn('Unable to update edited AI chat message');
    }
  }

  private async remove(scope: ChatScope, ids: number[]): Promise<void> {
    try {
      await this.prisma.aiChatMessage.deleteMany({ where: { ...scope, messageId: { in: ids } } });
    } catch {
      this.logger.warn('Unable to remove moderated AI chat messages');
    }
  }

  async record(
    scope: ThreadScope,
    limit: number,
    message: Pick<Message, 'message_id' | 'date'>,
    userId: number,
    authorName: string,
    text: string,
    receivedAt = memberMemoryTime(),
  ): Promise<boolean> {
    if (!limit || !text) return false;
    const { botId, chatId, threadId } = scope;
    const messageId = message.message_id;
    const member = String(userId);
    const createdAt = new Date(Number.isFinite(message.date) ? message.date * 1000 : Date.now()).toISOString();
    try {
      const [inserted] = await this.prisma.$transaction([
        this.prisma.$executeRaw`
          INSERT INTO ai_chat_messages (bot_id, chat_id, thread_id, message_id, user_id, author_name, text, created_at)
          SELECT ${botId}, ${chatId}, ${threadId}, ${messageId}, ${member}, ${authorName}, ${text.slice(0, 500)}, ${createdAt}
          WHERE NOT EXISTS (
            SELECT 1 FROM ai_member_extractions
            WHERE bot_id = ${botId} AND member_key = ${extractionMemberKey(botId, member)} AND deleted_at >= ${receivedAt}
          )
          ON CONFLICT (bot_id, chat_id, message_id) DO NOTHING
        `,
        this.prisma.$executeRaw`
          DELETE FROM ai_chat_messages
          WHERE bot_id = ${botId} AND chat_id = ${chatId} AND thread_id = ${threadId}
            AND message_id NOT IN (
              SELECT message_id FROM ai_chat_messages
              WHERE bot_id = ${botId} AND chat_id = ${chatId} AND thread_id = ${threadId}
              ORDER BY message_id DESC LIMIT ${limit}
            )
        `,
      ]);
      return inserted > 0;
    } catch {
      this.logger.warn('Unable to record AI chat context');
      return false;
    }
  }

  async recent(scope: ThreadScope, before: number, limit: number): Promise<ChatContextLine[]> {
    if (!limit) return [];
    try {
      const messages = await this.prisma.aiChatMessage.findMany({
        where: { ...scope, messageId: { lt: before } },
        orderBy: { messageId: 'desc' },
        take: limit,
        select: { authorName: true, text: true },
      });
      return messages.reverse();
    } catch {
      this.logger.warn('Unable to read AI chat context');
      return [];
    }
  }
}
