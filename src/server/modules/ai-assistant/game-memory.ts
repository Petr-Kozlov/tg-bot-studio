import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ChatMessage } from './ai-assistant.service';
import type { SourceDocument } from './source-document';

export interface GameConversation {
  history: ChatMessage[];
  requirements: string[];
  game?: SourceDocument;
  message: number;
  receivedAt?: number;
}

function memberDirectory(bot: string, user: string) {
  const key = createHash('sha256').update(JSON.stringify([bot, user])).digest('hex');
  return resolve(process.env.DATA_DIR || 'data', 'ai-conversations', 'members', key);
}

async function readConversation(file: string): Promise<GameConversation | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export class GameMemory {
  private static readonly pending = new Map<string, Promise<void>>();

  private static async lockPath(key: string) {
    const previous = GameMemory.pending.get(key);
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    GameMemory.pending.set(key, current);
    await previous;
    return () => {
      if (GameMemory.pending.get(key) === current) GameMemory.pending.delete(key);
      release();
    };
  }

  static async count(bot: string, user: string): Promise<number> {
    try {
      const entries = await readdir(memberDirectory(bot, user));
      return entries.filter(name => /^[a-f0-9]{64}$/.test(name)).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return 0;
    }
  }

  // Use the same lock as saves so the marker and file deletion cannot race a write.
  static async erase(bot: string, user: string, markDeleted: () => Promise<boolean>): Promise<boolean> {
    const directory = memberDirectory(bot, user);
    const unlock = await GameMemory.lockPath(directory);
    try {
      if (!(await markDeleted())) return false;
      await rm(directory, { recursive: true, force: true });
      return true;
    } finally {
      unlock();
    }
  }

  private readonly directory: string;
  private readonly file: string;
  private readonly legacyFile: string;

  constructor(bot: string, chat: string, thread: number, user: number, private readonly deletedAt?: () => Promise<number>) {
    const key = createHash('sha256').update(JSON.stringify([bot, chat, thread, user])).digest('hex');
    this.directory = memberDirectory(bot, String(user));
    this.file = resolve(this.directory, key);
    this.legacyFile = resolve(process.env.DATA_DIR || 'data', 'ai-conversations', key);
  }

  lock() {
    return GameMemory.lockPath(this.file);
  }

  private async wasErased(state: GameConversation): Promise<boolean> {
    const deletedAt = await this.deletedAt?.();
    return !!deletedAt && (state.receivedAt ?? 0) <= deletedAt;
  }

  async read(): Promise<GameConversation | undefined> {
    const unlock = await GameMemory.lockPath(this.directory);
    try {
      const state = await readConversation(this.file);
      if (state) return (await this.wasErased(state)) ? undefined : state;

      // Flat legacy files can be identified only when their original conversation key is known.
      const legacy = await readConversation(this.legacyFile);
      if (!legacy) return;
      if (await this.wasErased(legacy)) {
        await rm(this.legacyFile, { force: true });
        return;
      }
      await mkdir(this.directory, { recursive: true });
      await rename(this.legacyFile, this.file);
      return legacy;
    } finally {
      unlock();
    }
  }

  async save(state: GameConversation) {
    const unlock = await GameMemory.lockPath(this.directory);
    try {
      if (await this.wasErased(state)) return;
      await mkdir(this.directory, { recursive: true });
      const temp = this.file + '.' + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
        await rename(temp, this.file);
      } finally {
        await rm(temp, { force: true });
      }
      await rm(this.legacyFile, { force: true });
    } finally {
      unlock();
    }
  }
}

export const gameEdit = /(?:добавь|добавить|исправь|измени|поменяй|замени|убери|сделай|почини|доработай|ускорь|замедли|add|fix|change|remove)\s+/iu;
export const specificGameEdit = /босс|уровен|уровн|корабл|враг|оружи|прыж|стрельб|игрок|геймпле|boss|enemy|level/iu;

