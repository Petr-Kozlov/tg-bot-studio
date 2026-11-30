import { expect, test } from 'bun:test';
import { noticeDeleteMs, scheduleNoticeDelete } from '../common/utils/notice-delete.util';

test('notice lifetime defaults to a minute and 0 disables it', () => {
  expect(noticeDeleteMs({})).toBe(60_000);
  expect(noticeDeleteMs({ noticeDeleteSeconds: '' })).toBe(60_000);
  expect(noticeDeleteMs({ noticeDeleteSeconds: 'abc' })).toBe(60_000);
  expect(noticeDeleteMs({ noticeDeleteSeconds: -5 })).toBe(60_000);
  expect(noticeDeleteMs({ noticeDeleteSeconds: 0 })).toBe(0);
  expect(noticeDeleteMs({ noticeDeleteSeconds: '30' })).toBe(30_000);
  expect(noticeDeleteMs({ noticeDeleteSeconds: 10_000_000 })).toBe(86_400_000);
});

test('a disabled notice schedules no deletion', async () => {
  const deleted: number[] = [];
  const api = { deleteMessage: async (_chat: number | string, id: number) => { deleted.push(id); return true; } };
  scheduleNoticeDelete(api as never, 5, 7, { noticeDeleteSeconds: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(deleted).toEqual([]);
});
