import { expect, test } from 'bun:test';
import { AiAssistantService, type AiConfig } from '../modules/ai-assistant/ai-assistant.service';

const base = {
  provider: 'groq', apiKey: 'groq-key', model: 'main', gameModel: 'games', codeModel: 'coder', visionModel: 'vision',
  chatBaseUrl: 'http://chat.example/v1', chatApiKey: 'chat-key', chatModel: 'little',
} as AiConfig;
const actor = { bot: 'b', chat: 'c', user: 1, message: 2 };

function setup() {
  const seen: AiConfig[] = [];
  const service = new AiAssistantService({ listDocs: async () => [], startGroupCall: async () => 'id', endGroupCall: async () => undefined } as never, {} as never, {} as never);
  Object.assign(service, {
    retrieveKnowledgeDocs: async () => ({ context: '', sources: [] }),
    callOpenAiCompatible: async (cfg: AiConfig) => { seen.push(cfg); return { finishReason: 'stop', reply: 'ok', usage: null }; },
  });
  return { service, seen };
}

test('plain conversation goes to the chat endpoint with its own key', async () => {
  const { service, seen } = setup();
  await service.groupAnswer(base, [{ role: 'user', content: 'как дела?' }], actor);
  expect(seen[0]).toMatchObject({ provider: 'custom', baseUrl: 'http://chat.example/v1', apiKey: 'chat-key', model: 'little' });
});

test('code, game and image requests stay on the main provider', async () => {
  const { service, seen } = setup();
  await service.groupAnswer(base, [{ role: 'user', content: 'напиши функцию на python' }], actor);
  await service.groupAnswer(base, [{ role: 'user', content: 'сделай игру змейка' }], actor);
  await service.groupAnswer(base, [{ role: 'user', content: 'что на фото?' }], actor, 'data:image/png;base64,AA==');
  expect(seen.map((c) => [c.provider, c.apiKey, c.model])).toEqual([
    ['groq', 'groq-key', 'coder'], ['groq', 'groq-key', 'games'], ['groq', 'groq-key', 'vision'],
  ]);
});

test('incomplete chat settings never reuse the main key', async () => {
  const { service, seen } = setup();
  await service.groupAnswer({ ...base, chatApiKey: '' }, [{ role: 'user', content: 'привет' }], actor);
  await service.groupAnswer({ ...base, chatModel: ' ' }, [{ role: 'user', content: 'привет' }], actor);
  expect(seen.map((c) => [c.provider, c.apiKey, c.model])).toEqual([['groq', 'groq-key', 'main'], ['groq', 'groq-key', 'main']]);
});

test('spontaneous coding questions and malformed chat URLs stay on the main provider', async () => {
  const { service, seen } = setup();
  await service.groupAnswer(base, [{ role: 'user', content: 'как написать функцию на python?' }], { ...actor, spontaneous: true });
  await service.groupAnswer({ ...base, chatBaseUrl: '/' }, [{ role: 'user', content: 'привет' }], actor);
  await service.groupAnswer({ ...base, chatBaseUrl: 'ftp://x/v1' }, [{ role: 'user', content: 'привет' }], actor);
  expect(seen.map((c) => [c.provider, c.apiKey])).toEqual([['groq', 'groq-key'], ['groq', 'groq-key'], ['groq', 'groq-key']]);
});

test('coding follow-ups, odd settings and URLs with a query stay on the main provider', async () => {
  const { service, seen } = setup();
  await service.groupAnswer(base, [{ role: 'user', content: 'напиши функцию на python' }, { role: 'assistant', content: 'def f(): pass' },
    { role: 'user', content: 'сделай покороче' }], actor);
  await service.groupAnswer({ ...base, chatModel: 5 as never }, [{ role: 'user', content: 'привет' }], actor);
  await service.groupAnswer({ ...base, chatBaseUrl: 'https://g.example/v1?api-version=1' }, [{ role: 'user', content: 'привет' }], actor);
  expect(seen.map((c) => c.provider)).toEqual(['groq', 'groq', 'groq']);
});

test('raw mode sends only the member text without prompt or history', async () => {
  const sent: Array<[AiConfig, unknown]> = [];
  const service = new AiAssistantService({ listDocs: async () => [], startGroupCall: async () => 'id', endGroupCall: async () => undefined } as never, {} as never, {} as never);
  Object.assign(service, { callOpenAiCompatible: async (cfg: AiConfig, history: unknown) => { sent.push([cfg, history]); return { finishReason: 'stop', reply: 'ok', usage: null }; } });
  const raw = { ...base, rawMode: true, freshFacts: true, systemPrompt: 'persona' };
  await service.groupAnswer(raw, [{ role: 'user', content: 'старое' }, { role: 'assistant', content: 'ответ' },
    { role: 'user', content: 'Исходное сообщение: текст\nВопрос участника: привет' }], actor);
  await service.postComment(raw, 'пост', { ...actor, postKey: 'p' });
  expect(sent.map(([cfg, history]) => [cfg.systemPrompt, cfg.model, history])).toEqual([
    ['', 'little', [{ role: 'user', content: 'привет' }]],
    ['', 'little', [{ role: 'user', content: 'пост' }]],
  ]);
});

test('channel comments use the chat endpoint', async () => {
  const { service, seen } = setup();
  await service.postComment(base, 'новый пост', { ...actor, postKey: 'p' });
  expect(seen[0]).toMatchObject({ provider: 'custom', apiKey: 'chat-key', model: 'little' });
});
