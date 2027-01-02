// Extraction — LLM-based semantic extraction via configurable providers

import { createHash } from 'node:crypto';
import type { PreExtractedClaim } from '../layer0/types.js';
import type { Entity } from '../layer1/types.js';
import type { SmartwareConfig } from '../config.js';

const COMPILER_VERSION = '0.8.4';
const LLM_TIMEOUT_MS = 30_000;

const EXTRACT_SYSTEM = `You are a claim extractor for a personal knowledge management system.
Your job: read text and extract every meaningful fact as a structured claim.

CRITICAL RULES:
1. Extract SPECIFIC facts, not vague summaries. "Coffee is decision infrastructure for human-agent teams" is good. "Coffee is a product" is too vague.
2. Every named thing (product, tool, person, company, service) is a separate subject. Don't lump everything under one subject.
3. Capture relationships between entities: "RunLedger acts as CI regression gate for Coffee" → subject: RunLedger, predicate: description_is, object: "CI regression gate for Coffee"
4. Capture decisions and their rationale: "Chose X over Y because Z"
5. Set subject_type for each claim: person, tool, organisation, project, decision, concept, event, preference
6. The scope is where the text is kept, not what it is about. Never use the scope or a part of its name as a subject unless the text itself names it.

PREDICATES (use these exactly):
- description_is: what something IS or DOES (most common — use for definitions, roles, purposes)
- status_is: current state (active, rejected, deployed, planned, viable, deprecated, chosen, evaluated)
- decided_on: a decision that was made
- belongs_to: part of a larger system/project
- related_to: connected to another entity (use entity_ref type)
- created_by: who made it
- deadline_is: target date
- preference_is: a stated preference or principle
- type_is: classification/category
- located_in: physical or logical location
- version_is: version number
- value_is: a quantitative value (price, cost, metric)
- completed_at: when something was finished

TYPED VALUES:
- { "type": "text", "value": "descriptive string" }
- { "type": "date", "value": "YYYY-MM-DD" }
- { "type": "number", "value": 42 }
- { "type": "enum", "value": "active" }
- { "type": "boolean", "value": true }
- { "type": "entity_ref", "value": "OtherEntityName" }

EPISTEMIC LABELS:
- observed: directly stated in text
- asserted: claimed as fact by the author
- inferred: derived from context, not explicitly stated

CONFIDENCE:
- 0.9: directly and unambiguously stated
- 0.8: clearly stated but requires minor interpretation
- 0.7: reasonable inference from context
- 0.5: speculative or loosely implied

Respond with ONLY a JSON array. No markdown fences. No explanation.
Each claim: { subject_name, subject_type, predicate, object, scope, validity: { from, to }, epistemic, confidence, sensitive }`;

/** Whether a run may ask the model. A function is asked before each request, so a host can stop using the model during a run. */
export type LLMUse = boolean | (() => boolean);

export function mayUseLLM(use: LLMUse | undefined): boolean {
  return typeof use === 'function' ? use() : use === true;
}

type SupportedProvider = Exclude<SmartwareConfig['llm']['provider'], 'none'>;

/** Why a provider turned a request away for a reason that would stop the next one too. */
export type LLMRefusal = 'credit' | 'credentials' | 'model' | 'rate_limited' | 'unavailable';

/** Holds no provider text, which can quote the content that was sent. */
export class LLMRequestError extends Error {
  /** `refusal` is null when the failure may only concern this one text, such as a timeout. */
  constructor(message: string, readonly refusal: LLMRefusal | null, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LLMRequestError';
  }
}

function errorDetail(body: string): { codes: string; message: string } {
  let value: unknown = body;
  try { value = JSON.parse(body); } catch { /* Some gateways answer in plain text. */ }
  const error = value && typeof value === 'object' && 'error' in value ? value.error : value;
  if (!error || typeof error !== 'object') return { codes: '', message: typeof error === 'string' ? error : '' };
  const { code, type, message, details, metadata } = error as {
    code?: unknown; type?: unknown; message?: unknown;
    details?: { error_code?: unknown } | null; metadata?: { error_type?: unknown; limit_source?: unknown } | null;
  };
  // Anthropic says what kind of rate limit it is only in `details`, and OpenRouter only in `metadata`.
  const codes = [code, type, details?.error_code, metadata?.error_type, metadata?.limit_source];
  return { codes: codes.join(' '), message: typeof message === 'string' ? message : '' };
}

const SPENT = /credit|quota|billing|payment|insufficient[_ -]funds|spend(?:ing)?[_ -]limit|usage[_ -]?limit[_ -]?exceeded|API usage limits|balance[_ -](?:low|depleted|exhausted)|key[_ -]limit|_budget\b/i;

function refusalOf(status: number, body: string): LLMRefusal | null {
  const { codes, message } = errorDetail(body);
  // OpenRouter holds back part of a small balance while other requests run.
  if (status === 402) return /in_flight_budget/.test(codes) ? 'rate_limited' : 'credit';
  if (status === 401) return 'credentials';
  if (status === 404) return 'model';
  if (status === 400 || status === 403 || status === 429) {
    if (SPENT.test(codes)) return 'credit';
    // A rate limit can suggest adding credit or a payment method. It is still a rate limit.
    const paced = /rate[_ -]?limit/i.test(codes) || /^rate limit/i.test(message);
    if (!paced && SPENT.test(message)) return 'credit';
    if (status === 429) return 'rate_limited';
    // A provider can also use 403 for a text it will not read.
    if (status === 403) return /moderat|flagged|safety|policy|refus|request blocked/i.test(codes + ' ' + message) ? null : 'credentials';
  }
  return [502, 503, 504, 529].includes(status) ? 'unavailable' : null;
}

function requireEnv(name: string, provider: SupportedProvider): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new LLMRequestError(name + ' is required for the ' + provider + ' provider', 'credentials');
  }
  return value;
}

async function requestModel(name: string, url: string, headers: Record<string, string>, body: object): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
  } catch (error) {
    // A long text can time out alone. Any other failure means the provider could not be reached.
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new LLMRequestError(name + (timedOut ? ' took too long' : ' could not be reached'), timedOut ? null : 'unavailable', { cause: error });
  }
  if (!response.ok) {
    const refusal = refusalOf(response.status, await response.text().catch(() => ''));
    throw new LLMRequestError(name + ' request failed (' + response.status + ')', refusal);
  }
  const data: unknown = await response.json();
  // OpenRouter can report the model's own refusal inside a successful reply.
  if (data && typeof data === 'object' && 'error' in data && data.error) {
    const code = Number((data.error as { code?: unknown }).code);
    throw new LLMRequestError(name + ' request failed', refusalOf(Number.isInteger(code) ? code : 0, JSON.stringify(data)));
  }
  return data;
}

async function requestAnthropicText(config: SmartwareConfig, system: string | undefined, prompt: string, maxTokens: number): Promise<string> {
  const data = await requestModel('Anthropic', 'https://api.anthropic.com/v1/messages', {
    'anthropic-version': '2023-06-01',
    'x-api-key': requireEnv('ANTHROPIC_API_KEY', 'anthropic'),
  }, {
    model: config.llm.model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: prompt }],
  }) as { content?: Array<{ type?: string; text?: string }> };
  const text = data.content?.find(item => item.type === 'text')?.text?.trim();
  if (!text) throw new Error('Anthropic returned no text');
  return text;
}

/** Chat completions shared by OpenAI, OpenRouter and DeepSeek. */
async function requestChatText(
  name: string, url: string, headers: Record<string, string>,
  config: SmartwareConfig, system: string | undefined, prompt: string, maxTokens: number,
  settings: object = {},
): Promise<string> {
  const data = await requestModel(name, url, headers, {
    ...settings,
    model: config.llm.model,
    temperature: 0,
    max_tokens: maxTokens,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: prompt },
    ],
  }) as { choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }> };
  const content = data.choices?.[0]?.message?.content;
  const text = typeof content === 'string'
    ? content.trim()
    : Array.isArray(content)
      ? content.map(part => typeof part.text === 'string' ? part.text : '').join('').trim()
      : '';
  if (!text) throw new Error(name + ' returned no text');
  return text;
}

async function requestLLMText(config: SmartwareConfig, options: { system?: string; prompt: string; maxTokens: number }): Promise<string> {
  if (config.llm.provider === 'none') {
    return '';
  }
  if (config.llm.provider === 'anthropic') {
    return requestAnthropicText(config, options.system, options.prompt, options.maxTokens);
  }
  if (config.llm.provider === 'openai') {
    const organisation = process.env['OPENAI_ORG_ID']?.trim();
    return requestChatText('OpenAI', 'https://api.openai.com/v1/chat/completions', {
      authorization: 'Bearer ' + requireEnv('OPENAI_API_KEY', 'openai'),
      ...(organisation ? { 'OpenAI-Organization': organisation } : {}),
    }, config, options.system, options.prompt, options.maxTokens);
  }
  if (config.llm.provider === 'openrouter') {
    return requestChatText('OpenRouter', 'https://openrouter.ai/api/v1/chat/completions', {
      authorization: 'Bearer ' + requireEnv('OPENROUTER_API_KEY', 'openrouter'),
    }, config, options.system, options.prompt, options.maxTokens);
  }
  if (config.llm.provider === 'deepseek') {
    return requestChatText('DeepSeek', 'https://api.deepseek.com/chat/completions', {
      authorization: 'Bearer ' + requireEnv('DEEPSEEK_API_KEY', 'deepseek'),
      // Its models think unless told not to. That can use the whole token limit and leave the reply empty.
    }, config, options.system, options.prompt, options.maxTokens, { thinking: { type: 'disabled' } });
  }
  throw new Error('Unsupported llm provider: ' + config.llm.provider);
}

import type { RelationProposal } from './deterministic.js';

export interface LLMExtractionResult {
  claims: PreExtractedClaim[];
  relation_proposals: RelationProposal[];
  model: string;
  promptHash: string;
}

export async function extractClaimsLLM(
  content: string,
  scope: string,
  validityFrom: string,
  existingEntities: Entity[],
  config: SmartwareConfig,
): Promise<LLMExtractionResult> {
  if (config.llm.provider === 'none') {
    return { claims: [], relation_proposals: [], model: 'none', promptHash: '' };
  }

  const entityContext = existingEntities
    .slice(0, 50)
    .map(e => ({ id: e.id, name: e.canonical_name, type: e.type }));

  const userContent = `Extract claims from the following content. Use scope: "${scope}" and validity.from: "${validityFrom}" for all claims unless the text indicates otherwise.\n\nContent:\n${content}\n\nKnown entities (use these IDs when applicable):\n${JSON.stringify(entityContext)}`;

  const text = await requestLLMText(config, {
    system: EXTRACT_SYSTEM,
    prompt: userContent,
    maxTokens: 2000,
  });
  const promptHash = computePromptHash(EXTRACT_SYSTEM + userContent);

  let rawClaims: unknown[] = [];
  try {
    // Strip markdown code fences if present
    const cleaned = text.replace(/^```json?\n?/, '').replace(/\n?```$/, '').trim();
    rawClaims = JSON.parse(cleaned);
    if (!Array.isArray(rawClaims)) rawClaims = [];
  } catch {
    rawClaims = [];
  }

  const claims: PreExtractedClaim[] = rawClaims
    .filter(c => isValidRawClaim(c))
    .map(c => normaliseRawClaim(
      c as Record<string, unknown>,
      scope,
      validityFrom,
      config.llm.model,
      promptHash,
    ));

  const relation_proposals: RelationProposal[] = [];
  for (const claim of claims) {
    if (claim.predicate === 'related_to' && claim.object.type === 'entity_ref') {
      relation_proposals.push({
        kind: 'references',
        source_content: claim.subject_name,
        target_content: String(claim.object.value),
        rule_id: 'llm_entity_ref',
        observation_ids: [],
        origin: 'deterministic',
      });
    }
  }
  return { claims, relation_proposals, model: config.llm.model, promptHash };
}

function isValidRawClaim(c: unknown): boolean {
  if (typeof c !== 'object' || c === null) return false;
  const r = c as Record<string, unknown>;
  return typeof r['subject_name'] === 'string' &&
    typeof r['predicate'] === 'string' &&
    typeof r['object'] === 'object';
}

function normaliseRawClaim(
  raw: Record<string, unknown>,
  defaultScope: string,
  defaultFrom: string,
  model: string,
  promptHash: string,
): PreExtractedClaim {
  const validity = (raw['validity'] as { from?: string; to?: string | null } | undefined) ?? {};
  const from = validity.from ?? defaultFrom;
  const to = validity.to ?? null;

  return {
    subject_name: raw['subject_name'] as string,
    subject_type: (raw['subject_type'] as string) ?? undefined,
    predicate: raw['predicate'] as string,
    object: raw['object'] as PreExtractedClaim['object'],
    scope: (raw['scope'] as string) ?? defaultScope,
    validity: {
      from,
      to,
    },
    t_valid_from: { value: from, state: validity.from ? 'known' : 'inferred', basis: validity.from ? undefined : 'source_observed_at' },
    t_valid_to: to ? { value: to, state: 'known' } : { value: null, state: 'null' },
    epistemic: (raw['epistemic'] as PreExtractedClaim['epistemic']) ?? 'inferred',
    confidence: typeof raw['confidence'] === 'number' ? raw['confidence'] : 0.7,
    sensitive: !!(raw['sensitive']),
    extraction: {
      method: 'llm',
      model,
      compiler_version: COMPILER_VERSION,
      prompt_hash: promptHash,
    },
  };
}

function computePromptHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Generate a compiled markdown page using the active LLM provider */
export async function compileMarkdownLLM(
  entityName: string,
  entityType: string,
  claims: Array<{ predicate: string; object: { type: string; value: unknown }; epistemic: string; confidence: number }>,
  existingPage: string | null,
  config: SmartwareConfig,
): Promise<{ oneliner: string; paragraph: string; fullPage: string }> {
  if (config.llm.provider === 'none' || claims.length === 0) {
    const oneliner = `${entityName} (${entityType})`;
    const paragraph = claims.map(c => `${c.predicate}: ${JSON.stringify(c.object.value)}`).join('. ');
    const fullPage = `## ${entityName}\n\n${paragraph}`;
    return { oneliner, paragraph, fullPage };
  }

  const claimSummary = claims
    .map(c => `- ${c.predicate}: ${JSON.stringify(c.object.value)} (${c.epistemic}, conf: ${c.confidence.toFixed(2)})`)
    .join('\n');

  const prompt = `Synthesise the following claims about "${entityName}" (type: ${entityType}) into a concise knowledge page.

Claims:
${claimSummary}

${existingPage ? `Existing page:\n${existingPage}\n\n` : ''}Produce three sections:
1. ONE_LINER: A single sentence summary (under 100 characters)
2. PARAGRAPH: A 2-4 sentence paragraph with the key facts
3. FULL_PAGE: A complete markdown page with headings and details

Format your response as JSON:
{ "oneliner": "...", "paragraph": "...", "fullPage": "..." }`;

  const text = await requestLLMText(config, {
    prompt,
    maxTokens: 3000,
  });
  try {
    const cleaned = text.replace(/^```json?\n?/, '').replace(/\n?```$/, '').trim();
    const parsed = JSON.parse(cleaned) as { oneliner?: string; paragraph?: string; fullPage?: string };
    return {
      oneliner: parsed.oneliner ?? `${entityName} (${entityType})`,
      paragraph: parsed.paragraph ?? claimSummary,
      fullPage: parsed.fullPage ?? `## ${entityName}\n\n${claimSummary}`,
    };
  } catch {
    return {
      oneliner: `${entityName} (${entityType})`,
      paragraph: claimSummary,
      fullPage: `## ${entityName}\n\n${claimSummary}`,
    };
  }
}
