/**
 * Auto-removal of short-lived bot notices (achievement unlocks, rating awards)
 * so busy chats are not cluttered.
 * @module common/utils/notice-delete
 */
import type { Api } from 'grammy';

/** Delay used when a module config does not set `noticeDeleteSeconds`. */
export const DEFAULT_NOTICE_DELETE_SECONDS = 60;
const MAX_NOTICE_DELETE_SECONDS = 86_400;

/**
 * Resolves the notice lifetime from a module config.
 * Missing or invalid values fall back to the default; `0` disables removal.
 * @param {Record<string, unknown>} config - Module config.
 * @returns {number} Lifetime in milliseconds, `0` when removal is off.
 */
export function noticeDeleteMs(config: Record<string, unknown>): number {
  const raw = config.noticeDeleteSeconds;
  const fallback = DEFAULT_NOTICE_DELETE_SECONDS * 1000;
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim() !== '')) return fallback;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return fallback;
  return Math.min(Math.ceil(seconds), MAX_NOTICE_DELETE_SECONDS) * 1000;
}

/**
 * Deletes a sent notice after the configured delay. Pending deletions are
 * in-memory, so a restart inside the delay leaves that notice in the chat.
 * @param {Api} api - Telegram API of the sending bot.
 * @param {number | string} chatId - Chat holding the notice.
 * @param {number} messageId - Notice message id.
 * @param {Record<string, unknown>} config - Module config with `noticeDeleteSeconds`.
 */
export function scheduleNoticeDelete(
  api: Pick<Api, 'deleteMessage'>,
  chatId: number | string,
  messageId: number,
  config: Record<string, unknown>,
): void {
  const delay = noticeDeleteMs(config);
  if (delay <= 0) return;
  const timer = setTimeout(() => {
    void api.deleteMessage(chatId, messageId).catch(() => undefined);
  }, delay);
  timer.unref?.();
}
