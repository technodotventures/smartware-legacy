// A model provider that turns requests away (no credit, a refused key, no connection)
// is asked once per run, and unread observations can wait for it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { saveConfig, type SmartwareConfig } from '../../src/config.js';
import { SmartwareCore } from '../../src/core.js';
import { extractClaimsLLM, LLMRequestError } from '../../src/extraction/llm.js';

const OWNER = { type: 'person' as const, id: 'user:owner', display_name: 'Owner' };
const OPERATION = 'op_01J00000000000000000000001';
const NO_CREDIT = () => reply(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } });

const opened: SmartwareCore[] = [];
const directories: string[] = [];

beforeEach(() => {
  for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY']) vi.stubEnv(name, 'test-key');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const core of opened.splice(0)) core.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function reply(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

async function openCore(): Promise<SmartwareCore> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-refusal-'));
  directories.push(dataDir);
  const core = await SmartwareCore.open({ dataDir, ownerId: OWNER.id });
  opened.push(core);
  const config = core.getConfig();
  config.llm = { provider: 'anthropic', model: 'test-model' };
  saveConfig(config.data_dir, config);
  return core;
}

function observe(core: SmartwareCore, body: string, options: { sensitive?: boolean } = {}) {
  return core.observe({ actor: OWNER, type: 'message', scope: 'personal', content: { format: 'text/plain', body }, ...options });
}

/** Reads one fact from a note, and writes a page that says which call wrote it. */
function workingModel() {
  let calls = 0;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    calls += 1;
    const prompt = JSON.parse(String(init?.body)).messages[0].content as string;
    const subject = /Project (\w+)/.exec(prompt)?.[1] ?? 'Unknown';
    const text = prompt.startsWith('Extract claims')
      ? JSON.stringify([{ subject_name: subject, subject_type: 'project', predicate: 'status_is', object: { type: 'enum', value: /is (\w+)/.exec(prompt)?.[1] } }])
      : JSON.stringify({ oneliner: `Written by call ${calls}`, paragraph: 'From the model.', fullPage: 'The page.' });
    return reply(200, { content: [{ type: 'text', text }] });
  });
}

describe('the queue', () => {
  it('asks a provider without credit once, keeps the notes queued, and reads them when it works again', async () => {
    const core = await openCore();
    const names = ['Acacia', 'Birch', 'Cedar', 'Dogwood'];
    for (const name of names) await observe(core, `Project ${name} is approved.`);
    const refused = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => NO_CREDIT());

    expect(await core.drainCompileQueue({ useLLM: true, waitForLLM: true })).toMatchObject({
      claimed: 4, processed: 0, failed: 0, new_claims: 0, waiting: 4, llm_refusal: 'credit',
    });
    expect(refused).toHaveBeenCalledTimes(1);
    expect(core.compileQueueStats()).toMatchObject({ statuses: { pending: 4, running: 0, done: 0, failed: 0 }, freshness: { unverified: 4 } });
    expect(core.searchObservations({ actor: OWNER, query: 'Cedar', scope: 'personal' })).toHaveLength(1);

    refused.mockRestore();
    const model = workingModel();
    const done = await core.drainCompileQueue({ useLLM: true, waitForLLM: true });
    expect(done).toMatchObject({ processed: 4, waiting: 0 });
    expect(done).not.toHaveProperty('llm_refusal');
    expect(model).toHaveBeenCalledTimes(4);
    const { claims } = core.readKnowledgeGraph({ actor: OWNER, scopes: ['personal'] });
    expect(claims.filter(claim => claim.provenance.model_id === 'test-model')).toHaveLength(4);
  });

  it('still finishes notes that never go to a model', async () => {
    const core = await openCore();
    await observe(core, 'Project Acacia is approved.');
    await observe(core, 'Private deadline: 2026-10-01.', { sensitive: true });
    await observe(core, 'Short');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => NO_CREDIT());
    expect(await core.drainCompileQueue({ useLLM: true, waitForLLM: true })).toMatchObject({ claimed: 3, processed: 2, waiting: 1 });
  });

  it('uses local rules for every note when it was not told to wait, after one call', async () => {
    const core = await openCore();
    for (const day of ['01', '02', '03']) await observe(core, `Deadline: 2026-11-${day} for the release.`);
    const refused = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => NO_CREDIT());
    expect(await core.drainCompileQueue({ useLLM: true })).toMatchObject({ processed: 3, waiting: 0, llm_refusal: 'credit' });
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('does not hold back the queue for a failure that concerns one note', async () => {
    const core = await openCore();
    await observe(core, 'Deadline: 2026-11-01 for the release.');
    await observe(core, 'Deadline: 2026-11-02 for the release.');
    const slow = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('Too slow', 'TimeoutError'));
    const batch = await core.drainCompileQueue({ useLLM: true, waitForLLM: true });
    expect(batch).toMatchObject({ processed: 2, waiting: 0 });
    expect(batch).not.toHaveProperty('llm_refusal');
    expect(slow).toHaveBeenCalledTimes(2);
  });

  it('reads private notes at once while the host knows of a refusal, and leaves the others in their place', async () => {
    const core = await openCore();
    for (const name of ['Acacia', 'Birch', 'Cedar']) await observe(core, `Project ${name} is approved.`);
    const dropped = await observe(core, 'Project Dogwood is approved.');
    await core.forget({ actor: OWNER, target: { type: 'observation', id: dropped.id }, mode: 'tombstone', reason: 'test' });
    const secret = await observe(core, 'Private deadline: 2026-10-01.', { sensitive: true });
    const oldest = core.compileQueueStats()?.timing.oldest_pending_at;
    const asked = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => NO_CREDIT());

    for (const useLLM of [true, false]) {
      const batch = await core.drainCompileQueue({ limit: 2, useLLM, waitForLLM: true, llmRefusal: 'credit' });
      expect(batch).toMatchObject({ processed: useLLM ? 1 : 0, waiting: 0, llm_refusal: 'credit' });
      expect(core.compileQueueStats()).toMatchObject({ pending_count: 3, statuses: { running: 0 }, timing: { oldest_pending_at: oldest } });
    }
    expect(core.getObservationFreshness(secret.id)).toBe('EXTRACTED');
    expect(core.readKnowledgeGraph({ actor: OWNER, scopes: ['personal'], include_sensitive: true }).claims.length).toBeGreaterThan(0);
    expect(asked).not.toHaveBeenCalled();
  });

  it('stops asking in the middle of a batch when the host turns the model off', async () => {
    const core = await openCore();
    for (const name of ['Acacia', 'Birch', 'Cedar']) await observe(core, `Project ${name} is approved.`);
    let on = true;
    const model = workingModel();
    const answer = model.getMockImplementation()!;
    model.mockImplementation((...request) => { on = false; return answer(...request); });
    expect(await core.drainCompileQueue({ useLLM: () => on, waitForLLM: true })).toMatchObject({ processed: 3, waiting: 0 });
    expect(model).toHaveBeenCalledTimes(1);
  });
});

describe('compile', () => {
  it('leaves unread notes for a later run and does not ask for pages either', async () => {
    const core = await openCore();
    await observe(core, 'Project Acacia is approved.');
    await observe(core, 'Project Birch is approved.');
    const refused = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => NO_CREDIT());
    const first = await core.compile({ actor: OWNER, scope: 'personal', use_llm: true, wait_for_llm: true });
    expect(first.claims_created).toBe(0);
    expect(first.telemetry).toMatchObject({ llm_refusal: 'credit', llm_waiting: 2, llm_extraction_attempted: 1, llm_synthesis_attempted: 0 });
    expect(refused).toHaveBeenCalledTimes(1);

    refused.mockRestore();
    workingModel();
    const second = await core.compile({ actor: OWNER, scope: 'personal', use_llm: true, wait_for_llm: true });
    expect(second.claims_created).toBeGreaterThanOrEqual(2);
    expect(second.telemetry).not.toHaveProperty('llm_refusal');
    expect(second.telemetry).not.toHaveProperty('llm_waiting');
  });

  it('asks for a page again only when its facts changed', async () => {
    const core = await openCore();
    await observe(core, 'Project Acacia is approved.');
    await observe(core, 'Project Birch is approved.');
    const model = workingModel();
    const run = (use_llm: boolean) => core.compile({ actor: OWNER, scope: 'personal', use_llm });
    const first = await run(true);
    const pages = first.audit.map(entry => entry.path);
    expect(first.telemetry.llm_synthesis_attempted).toBe(pages.length);
    const read = () => pages.map(file => fs.readFileSync(file, 'utf-8'));
    const written = read();
    const calls = model.mock.calls.length;

    // Neither another run nor local rules replace what the model wrote.
    for (const useModel of [true, false]) {
      const again = await run(useModel);
      expect(again).toMatchObject({ pages_compiled: 0, telemetry: { llm_synthesis_attempted: 0 } });
      expect(read()).toEqual(written);
    }
    expect(model).toHaveBeenCalledTimes(calls);

    await observe(core, 'Project Birch is cancelled.');
    const changed = await run(true);
    expect(changed.audit.length).toBeGreaterThan(0);
    expect(changed.audit.every(entry => entry.entity_name.endsWith('Birch'))).toBe(true);
    expect(model).toHaveBeenCalledTimes(calls + 1 + changed.audit.length);

    // A page whose facts changed never keeps the old text, even without the model.
    await observe(core, 'Project Birch is paused.');
    vi.mocked(fetch).mockImplementation(async () => NO_CREDIT());
    const local = await run(true);
    expect(local.audit.find(entry => entry.entity_name === 'Project Birch')).toMatchObject({ model: null });
  });

  it('stops asking for pages after the first refusal', async () => {
    const core = await openCore();
    for (const name of ['Acacia', 'Birch', 'Cedar']) await observe(core, `Project ${name} is approved.`);
    await core.compile({ actor: OWNER, scope: 'personal', use_llm: false });
    const refused = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => NO_CREDIT());
    const { telemetry } = await core.compile({ actor: OWNER, scope: 'personal', use_llm: true });
    expect(telemetry).toMatchObject({ llm_refusal: 'credit', llm_synthesis_attempted: 1, llm_synthesis_failed: 1 });
    expect(refused).toHaveBeenCalledTimes(1);
  });
});

describe('compile without the model', () => {
  it('rebuilds pages while the host knows of a refusal, and keeps the notes for the model', async () => {
    const core = await openCore();
    for (const name of ['Acacia', 'Birch', 'Cedar']) await observe(core, `Project ${name} is approved.`);
    await observe(core, 'Project Birch is owned by Dana.');
    const model = workingModel();
    const { audit } = await core.compile({ actor: OWNER, scope: 'personal', use_llm: true });
    const topic = (name: string) => audit.find(entry => entry.entity_name === name)!;
    const page = (name: string) => fs.readFileSync(topic(name).path, 'utf-8');
    const approved = (name: string) => core.readKnowledgeGraph({ actor: OWNER, scopes: ['personal'] }).claims
      .find(claim => claim.subject_id === topic(name).entity_id && claim.object.value === 'approved')!.claim_id;
    const untouched = page('Cedar');
    await core.correct({ actor: OWNER, target_claim_id: approved('Acacia'), corrected_object: { type: 'enum', value: 'cancelled' }, reason: 'test' });
    await core.forget({ actor: OWNER, target: { type: 'claim', id: approved('Birch') }, mode: 'tombstone', reason: 'test' });
    await observe(core, 'Project Elm is approved.');
    const secret = await observe(core, 'Private deadline: 2026-10-01.', { sensitive: true });
    model.mockClear();

    const run = { actor: OWNER, scope: 'personal', use_llm: false, wait_for_llm: true, operation_id: OPERATION };
    const paused = await core.compile({ ...run, llm_refusal: 'credit' });
    expect(paused.telemetry).toMatchObject({ llm_refusal: 'credit', llm_waiting: 1, llm_extraction_attempted: 0, llm_synthesis_attempted: 0 });
    expect(core.getObservationFreshness(secret.id)).toBe('EXTRACTED');
    expect(page('Acacia')).toContain('cancelled');
    for (const name of ['Acacia', 'Birch']) expect(page(name)).not.toContain('approved');
    expect(page('Cedar')).toBe(untouched);
    expect(core.compileQueueStats()?.freshness.unverified).toBe(1);
    expect(model).not.toHaveBeenCalled();
    // The host's knowledge is not part of the operation, so a retry after the refusal still matches.
    expect((await core.compile(run)).telemetry.replayed).toBe(true);
  });

  it('stops asking for notes and pages when the host turns the model off', async () => {
    const core = await openCore();
    for (const name of ['Acacia', 'Birch', 'Cedar']) await observe(core, `Project ${name} is approved.`);
    const model = workingModel();
    let left = 1;
    const notes = await core.compile({ actor: OWNER, scope: 'personal', use_llm: () => left-- > 0 });
    expect(notes.telemetry).toMatchObject({ llm_extraction_attempted: 1, llm_synthesis_attempted: 0 });
    left = 2;
    const pages = await core.compile({ actor: OWNER, scope: 'personal', use_llm: () => left-- > 0 });
    expect(pages.telemetry).toMatchObject({ llm_extraction_attempted: 0, llm_synthesis_attempted: 2 });
    expect(pages.pages_compiled).toBeGreaterThan(2);
    expect(model).toHaveBeenCalledTimes(3);
  });
});

describe('why a provider turned a request away', () => {
  const cases: Array<[string, SmartwareConfig['llm']['provider'], () => Response, string | null]> = [
    ['Anthropic without credit', 'anthropic', NO_CREDIT, 'credit'],
    ['Anthropic billing', 'anthropic', () => reply(402, { error: { type: 'billing_error' } }), 'credit'],
    ['Anthropic overloaded', 'anthropic', () => reply(529, { error: { type: 'overloaded_error', message: 'Overloaded' } }), 'unavailable'],
    ['Anthropic rate limit', 'anthropic', () => reply(429, { error: { type: 'rate_limit_error', message: 'This request would exceed your rate limit.' } }), 'rate_limited'],
    ['Anthropic monthly cap', 'anthropic', () => reply(429, { error: { type: 'rate_limit_error', message: 'You will regain access on 2026-09-01.', details: { error_code: 'enforced_spend_limit_reached' } } }), 'credit'],
    ['Anthropic limit of the owner', 'anthropic', () => reply(400, { error: { type: 'invalid_request_error', message: 'You have reached your specified API usage limits.' } }), 'credit'],
    ['Anthropic limit of a workspace', 'anthropic', () => reply(400, { error: { type: 'invalid_request_error', message: 'You have reached your specified workspace API usage limits.' } }), 'credit'],
    ['Anthropic ramp limit', 'anthropic', () => reply(429, { error: { type: 'rate_limit_error', message: 'Raise your spend limit.', details: { error_code: 'ramp_limit_exceeded' } } }), 'rate_limited'],
    ['OpenAI quota', 'openai', () => reply(429, { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'You exceeded your current quota.' } }), 'credit'],
    ['OpenAI rate limit that mentions billing', 'openai', () => reply(429, { error: { type: 'tokens', code: 'rate_limit_exceeded', message: 'Rate limit reached. Add a payment method to your billing account.' } }), 'rate_limited'],
    ['OpenAI key', 'openai', () => reply(401, { error: { code: 'invalid_api_key' } }), 'credentials'],
    ['OpenAI model', 'openai', () => reply(404, { error: { code: 'model_not_found' } }), 'model'],
    ['OpenAI fault', 'openai', () => reply(500, 'Internal error'), null],
    ['OpenAI request it cannot read', 'openai', () => reply(400, { error: { code: 'context_length_exceeded', message: 'Too long.' } }), null],
    ['OpenRouter without credit', 'openrouter', () => reply(402, { error: { code: 402, message: 'Insufficient credits' } }), 'credit'],
    ['OpenRouter refusal in a successful reply', 'openrouter', () => reply(200, { error: { code: 402, message: 'Insufficient credits' } }), 'credit'],
    ['OpenRouter busy with other requests', 'openrouter', () => reply(402, { error: { code: 402, message: 'This request would exceed your available credits.', metadata: { limit_source: 'openrouter_in_flight_budget' } } }), 'rate_limited'],
    ['OpenRouter budget of the owner', 'openrouter', () => reply(403, { error: { code: 403, message: 'Limit reached.', metadata: { limit_source: 'openrouter_workspace_budget' } } }), 'credit'],
    ['OpenRouter key limit', 'openrouter', () => reply(403, { error: { code: 403, message: 'Key limit exceeded (daily limit).' } }), 'credit'],
    ['OpenRouter free daily limit', 'openrouter', () => reply(429, { error: { code: 429, message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day.' } }), 'rate_limited'],
    ['OpenRouter rate limit that mentions credit', 'openrouter', () => reply(429, { error: { code: 429, message: 'Add credits to continue.', metadata: { error_type: 'rate_limit_exceeded' } } }), 'rate_limited'],
    ['OpenRouter block of one text', 'openrouter', () => reply(403, { error: { code: 403, message: 'Request blocked: prompt injection patterns detected' } }), null],
    ['OpenRouter moderation of one text', 'openrouter', () => reply(403, { error: { code: 403, message: 'Your input was flagged.' } }), null],
  ];
  it.each(cases)('%s', async (_name, provider, answer, refusal) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
    const config = { llm: { provider, model: 'test-model' } } as SmartwareConfig;
    const error = await extractClaimsLLM('A note.', 'personal', '2026-01-01', [], config).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(LLMRequestError);
    expect((error as LLMRequestError).refusal).toBe(refusal);
    expect((error as LLMRequestError).message).not.toMatch(/credit|flagged|payment/i);
  });

  it('a missing key and a lost connection', async () => {
    const config = { llm: { provider: 'anthropic', model: 'test-model' } } as SmartwareConfig;
    const fetched = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    await expect(extractClaimsLLM('A note.', 'personal', '2026-01-01', [], config)).rejects.toMatchObject({ refusal: 'unavailable' });
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    await expect(extractClaimsLLM('A note.', 'personal', '2026-01-01', [], config)).rejects.toMatchObject({ refusal: 'credentials' });
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});
