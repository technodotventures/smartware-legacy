import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { SmartwareConfig } from '../src/config.js';
import { compileMarkdownLLM, extractClaimsLLM, LLMRequestError } from '../src/extraction/llm.js';

const SECRET = 'deepseek-test-key';
const use = (provider: 'deepseek' | 'openai') => ({ llm: { provider, model: 'deepseek-flash' } }) as SmartwareConfig;
const extract = (provider: 'deepseek' | 'openai') =>
  extractClaimsLLM('Atlas is approved.', 'personal', '2027-01-01T00:00:00Z', [], use(provider));

function answer(status: number, body: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(body), { status }));
}

beforeEach(() => {
  vi.stubEnv('DEEPSEEK_API_KEY', SECRET);
  vi.stubEnv('OPENAI_API_KEY', 'openai-test-key');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('reads claims from DeepSeek with its own key and without thinking first', async () => {
  const claim = { subject_name: 'Atlas', predicate: 'status_is', object: { type: 'enum', value: 'approved' } };
  const asked = answer(200, { choices: [{ message: { content: JSON.stringify([claim]) } }] });
  const { claims, model } = await extract('deepseek');
  expect(claims).toMatchObject([{ subject_name: 'Atlas', extraction: { method: 'llm', model: 'deepseek-flash' } }]);
  expect(model).toBe('deepseek-flash');
  const [url, request] = asked.mock.calls[0]!;
  expect(url).toBe('https://api.deepseek.com/chat/completions');
  expect(request?.headers).toMatchObject({ authorization: 'Bearer ' + SECRET });
  expect(JSON.parse(String(request?.body))).toMatchObject({ model: 'deepseek-flash', max_tokens: 2000, thinking: { type: 'disabled' } });
});

it('writes pages without thinking first', async () => {
  const page = { oneliner: 'Atlas is approved.', paragraph: 'Approved.', fullPage: '## Atlas' };
  const asked = answer(200, { choices: [{ message: { content: JSON.stringify(page) } }] });
  const claims = [{ predicate: 'status_is', object: { type: 'enum', value: 'approved' }, epistemic: 'observed', confidence: 0.9 }];
  expect(await compileMarkdownLLM('Atlas', 'project', claims, null, use('deepseek'))).toEqual(page);
  expect(JSON.parse(String(asked.mock.calls[0]![1]?.body)).thinking).toEqual({ type: 'disabled' });
});

it('sends the setting to DeepSeek only', async () => {
  const asked = answer(200, { choices: [{ message: { content: '[]' } }] });
  await extract('openai');
  expect(JSON.parse(String(asked.mock.calls[0]![1]?.body))).not.toHaveProperty('thinking');
});

it.each([
  [402, 'Insufficient Balance', 'credit'],
  [401, 'Authentication Fails, Your api key is invalid', 'credentials'],
  [503, 'Server is overloaded', 'unavailable'],
])('explains a %i reply without quoting it', async (status, message, refusal) => {
  answer(status, { error: { message, type: 'unknown_error', code: 'invalid_request_error' } });
  const error = await extract('deepseek').catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(LLMRequestError);
  expect(error).toMatchObject({ refusal });
  expect(String(error)).not.toContain(message);
});

it('needs its key', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', '');
  const asked = vi.spyOn(globalThis, 'fetch');
  await expect(extract('deepseek')).rejects.toMatchObject({ refusal: 'credentials' });
  expect(asked).not.toHaveBeenCalled();
});
