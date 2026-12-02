import { expect, test } from 'bun:test';
import { AiAssistantService, type AiConfig } from '../modules/ai-assistant/ai-assistant.service';
import { asksForDrawing } from '../modules/ai-assistant/generated-file';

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

test.each([
  ['нарисуй иконку', true], ['создай картинку', true], ['сгенерируй иллюстрацию', true],
  ['сделай логотип', true], ['создай векторный рисунок', true], ['напиши SVG', true],
  ['нарисуй кота', true], ['generate an illustration', true], ['сделай игру змейка', false],
  ['напиши функцию на python для создания картинки', false], ['что такое SVG?', false], ['как нарисовать логотип?', false],
] as const)('detects drawing intent in "%s"', (question, expected) => {
  expect(asksForDrawing(question)).toBe(expected);
});

test('drawing uses its own model and output budget on the main provider', async () => {
  const { service, seen } = setup();
  const turns = [{ role: 'user' as const, content: 'Исходное сообщение: пример\nВопрос участника: нарисуй иконку' }];
  const drawing = { ...base, drawModel: ' qwen ', codeMaxTokens: 3000 };
  await service.groupAnswer({ ...drawing, drawMaxTokens: 850.9 }, turns, actor);
  await service.groupAnswer({ ...drawing, drawMaxTokens: 0 }, turns, actor);
  await service.groupAnswer(drawing, turns, actor);
  await service.groupAnswer({ ...drawing, drawModel: ' ' }, turns, actor);
  await service.groupAnswer(drawing, [{ role: 'user', content: 'нарисуй кота' }], actor);
  expect(seen.map((c) => [c.provider, c.apiKey, c.model, c.maxTokens])).toEqual([
    ['groq', 'groq-key', 'qwen', 850], ['groq', 'groq-key', 'qwen', 1000],
    ['groq', 'groq-key', 'qwen', 1000], ['groq', 'groq-key', 'coder', 3000], ['groq', 'groq-key', 'qwen', 1000],
  ]);
});

test('drawing generation does not retry after spending its output budget', async () => {
  const { service } = setup();
  const reply = 'FILE: drawing.svg\n<svg>';
  let calls = 0;
  Object.assign(service, {
    callOpenAiCompatible: async () => { calls++; return { finishReason: 'length', reply, usage: null }; },
  });
  expect(await service.groupAnswer({ ...base, drawModel: 'qwen' }, [{ role: 'user', content: 'нарисуй SVG' }], actor)).toBe(reply);
  expect(calls).toBe(1);
});

test('drawing settings leave games, documents, vision and spontaneous routing intact', async () => {
  const { service, seen } = setup();
  const config = { ...base, drawModel: 'qwen', drawMaxTokens: 1000, codeMaxTokens: 3000, gameMaxTokens: 3500, maxTokens: 500 };
  const drawing = [{ role: 'user' as const, content: 'нарисуй SVG' }];
  await service.groupAnswer(config, [{ role: 'user', content: 'сделай игру змейка с логотипом' }], actor);
  await service.groupAnswer(config, drawing, actor, undefined, { name: 'notes.txt', content: 'source', game: false });
  await service.groupAnswer(config, drawing, actor, 'data:image/png;base64,AA==');
  await service.groupAnswer(config, drawing, { ...actor, spontaneous: true });
  expect(seen.map((c) => [c.model, c.maxTokens])).toEqual([
    ['games', 3500], ['coder', 3000], ['vision', 3000], ['main', 500],
  ]);
  expect(seen[3].systemPrompt).toContain('Ты сам решил вклиниться в разговор, тебя не звали.');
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
