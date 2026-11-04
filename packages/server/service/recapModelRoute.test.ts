import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  BALANCED_EXTRACTION_MODEL,
  RECAP_GENERATION_MODEL,
  RECAP_INNER_MODEL_ID,
  RECAP_INNER_OPENROUTER_MODEL,
  RELATIONSHIP_RECAP_MODEL,
  type AiModelInfo,
} from '@rita-berenice/shared/domain';
import { MODEL_LIMITS_INFO, SEMANTIC_MODEL_ALIASES, SUPPORTED_MODEL_INFO } from '@rita-berenice/shared/config';
import {
  hasModelRoute,
  ModelRouteUnavailableError,
  resolveModelRouteInfo,
  resolveUtilityModelInfo,
  resolveUtilityModelInfoForKeyTypes,
  toSemanticModelId,
} from '@rita-berenice/shared/util';

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '..');
const repoRoot = join(serverRoot, '..', '..');

/** Tests run from source via tsx; fall back to built output if a .ts file is absent. */
const read = (absPath: string): string => readFileSync(absPath, 'utf8');
const readService = (name: string): string => read(join(here, name));
const readShared = (rel: string): string => read(join(repoRoot, rel));

const factualSource = () => readService('factualRecapGenerationService.ts');
const relationshipSource = () => readService('relationshipRecapGenerationService.ts');
const factualJobSource = () => readService('recapGenerationJobService.ts');
const llmServiceSource = () => readService('llmService.ts');
const aiInfoSource = () => readShared('packages/shared/domain/aimodel/aiInfo.type.ts');
const supportSource = () => readShared('packages/shared/config/supportAiModelInfo.ts');

test('factual recap stays on Terra while relationship recap defaults to the reviewed Gemini route', () => {
  // The policy variable is the unversioned alias; versioned wire ids appear only
  // in the alias table and the adapter fixtures below.
  assert.equal(RECAP_INNER_MODEL_ID, 'gpt-terra-latest');
  const directWire = SEMANTIC_MODEL_ALIASES[RECAP_INNER_MODEL_ID].direct.model;
  assert.equal(RECAP_GENERATION_MODEL.model, directWire);
  assert.equal(toSemanticModelId(RECAP_GENERATION_MODEL.model), directWire);
  assert.equal(RECAP_GENERATION_MODEL.model, 'gpt-5.6-terra');
  assert.equal(RELATIONSHIP_RECAP_MODEL.model, 'google/gemini-3.8-flash');
  assert.equal(RELATIONSHIP_RECAP_MODEL.platform, 'openrouter');
  assert.equal(RELATIONSHIP_RECAP_MODEL.provider, 'google');
  assert.ok(factualSource().includes('RECAP_INNER_OPENROUTER_MODEL'));
  assert.ok(relationshipSource().includes('RELATIONSHIP_RECAP_MODEL'));
});

test('the recap model is registered with limits and reachable on both routes', () => {
  const { model } = RECAP_GENERATION_MODEL;
  const limits = MODEL_LIMITS_INFO[model];
  assert.ok(limits, 'the recap model must have token limits');
  assert.equal(RECAP_GENERATION_MODEL.maxTokens, limits!.recommendedOutputTokens);
  for (const platform of ['direct', 'openrouter'] as const) {
    const providers = (SUPPORTED_MODEL_INFO as Record<string, Record<string, readonly string[]>>)[platform]!;
    assert.ok(providers.openai, `${platform} must offer an OpenAI provider`);
    const wire = SEMANTIC_MODEL_ALIASES[RECAP_INNER_MODEL_ID][platform].model;
    assert.ok(providers.openai!.includes(wire), `${wire} must be listed on ${platform}/openai so it is routable there`);
  }
});

test('the relationship default Gemini model is registered and preserves explicit overrides', () => {
  const { model } = RELATIONSHIP_RECAP_MODEL;
  assert.equal(model, 'google/gemini-3.8-flash');
  assert.ok(MODEL_LIMITS_INFO[model]);
  assert.equal(RELATIONSHIP_RECAP_MODEL.maxTokens, MODEL_LIMITS_INFO[model]!.recommendedOutputTokens);
  assert.ok(SUPPORTED_MODEL_INFO.openrouter.google.includes(model));
  assert.ok(SUPPORTED_MODEL_INFO.direct.google.includes('gemini-3.8-flash'));
  assert.ok(relationshipSource().includes('options.modelInfo ?? RELATIONSHIP_RECAP_MODEL'));
  assert.ok(relationshipSource().includes('modelInfo: AiModelInfo = RELATIONSHIP_RECAP_MODEL'));
});

test('the relationship model has an independent relationship-specific default', () => {
  assert.notDeepEqual(RELATIONSHIP_RECAP_MODEL, RECAP_GENERATION_MODEL);
  assert.equal(RELATIONSHIP_RECAP_MODEL.model, 'google/gemini-3.8-flash');
  assert.ok(/export\s+const\s+RELATIONSHIP_RECAP_MODEL/.test(aiInfoSource()), 'the alias export must remain');
});

test('factual Terra remains on its alias route under every credential combination', () => {
  // A route change keeps factual generation on the same Terra model.
  for (const keys of [['openaiApiKey'], ['openrouterApiKey'], ['openaiApiKey', 'openrouterApiKey']] as const) {
    const resolved = resolveModelRouteInfo(RECAP_GENERATION_MODEL, keys);
    const expected = SEMANTIC_MODEL_ALIASES[RECAP_INNER_MODEL_ID][resolved.platform as 'direct' | 'openrouter'].model;
    assert.equal(resolved.model, expected, `keys=${keys} must stay on the alias table wire id`);
  }
  // With only an OpenRouter key, factual generation reaches Terra as `openai/gpt-5.6-terra`.
  const openRouterOnly = resolveModelRouteInfo(RECAP_GENERATION_MODEL, ['openrouterApiKey']);
  assert.equal(openRouterOnly.platform, 'openrouter');
  assert.equal(openRouterOnly.model, 'openai/gpt-5.6-terra');
  assert.equal(openRouterOnly.model.split('/').length, 2, 'the OpenRouter id is prefixed exactly once');
});

test('relationship generation resolves the selected Gemini model without changing the factual route', () => {
  const openRouterOnly = resolveModelRouteInfo(RELATIONSHIP_RECAP_MODEL, ['openrouterApiKey']);
  assert.equal(openRouterOnly.platform, 'openrouter');
  assert.equal(openRouterOnly.provider, 'google');
  assert.equal(openRouterOnly.model, 'google/gemini-3.8-flash');
  assert.equal(
    resolveModelRouteInfo(RELATIONSHIP_RECAP_MODEL, ['googleApiKey']).model,
    'gemini-3.8-flash',
    'direct Gemini is an allowed same-model fallback',
  );
  assert.equal(resolveModelRouteInfo(RECAP_GENERATION_MODEL, ['openrouterApiKey']).model, 'openai/gpt-5.6-terra');
});

test('inner recap generation prefers OpenRouter when configured, direct otherwise', () => {
  // User-confirmed precedence for the inner request: a valid OpenRouter credential
  // wins even when a direct key also exists; direct-only keeps existing behavior;
  // neither credential fails before any provider client is built. The model never
  // changes on any path - only the route does.
  const expectedWire = SEMANTIC_MODEL_ALIASES[RECAP_INNER_MODEL_ID];
  const openRouterOnly = resolveModelRouteInfo(RECAP_INNER_OPENROUTER_MODEL, ['openrouterApiKey']);
  assert.equal(openRouterOnly.platform, 'openrouter');
  assert.equal(openRouterOnly.model, expectedWire.openrouter.model);
  const directOnly = resolveModelRouteInfo(RECAP_INNER_OPENROUTER_MODEL, ['openaiApiKey']);
  assert.equal(directOnly.platform, 'direct');
  assert.equal(directOnly.model, expectedWire.direct.model);
  const both = resolveModelRouteInfo(RECAP_INNER_OPENROUTER_MODEL, ['openaiApiKey', 'openrouterApiKey']);
  assert.equal(both.platform, 'openrouter', 'OpenRouter wins when both credentials exist');
  assert.equal(both.model, expectedWire.openrouter.model);
  assert.throws(
    () => resolveModelRouteInfo(RECAP_INNER_OPENROUTER_MODEL, []),
    (error: unknown) => error instanceof ModelRouteUnavailableError,
  );
  assert.throws(
    () => resolveModelRouteInfo(RECAP_INNER_OPENROUTER_MODEL, ['googleApiKey']),
    (error: unknown) => error instanceof ModelRouteUnavailableError,
    'an unrelated provider key must not satisfy the recap route',
  );
});

test('both recap services default to the canonical model, and neither inherits the source turn', () => {
  assert.ok(factualJobSource().includes('options.modelInfo ?? RECAP_GENERATION_MODEL'));
  assert.ok(relationshipSource().includes('options.modelInfo ?? RELATIONSHIP_RECAP_MODEL'));
  assert.ok(factualSource().includes('modelInfo: AiModelInfo = RECAP_INNER_OPENROUTER_MODEL'));
  assert.ok(relationshipSource().includes('modelInfo: AiModelInfo = RELATIONSHIP_RECAP_MODEL'));
  for (const [name, source] of [
    ['factual', factualJobSource()],
    ['relationship', relationshipSource()],
  ] as const) {
    assert.equal(
      source.includes('resolveUtilityModelInfo'),
      false,
      `${name} generation must not inherit the source turn model`,
    );
  }
});

test('factual repair inherits its source route while relationship output fails closed without repair', () => {
  // Factual recap repair remains on the producing model. Relationship v4 uses one provider
  // response for narrative and metadata, so malformed output fails closed without a second call.
  assert.ok(
    factualSource().includes('repairModelInfo: modelInfo'),
    'the factual retry/repair must pass the generating model',
  );
  assert.equal(relationshipSource().includes('repairStructuredLlmOutput'), false);
  assert.ok(relationshipSource().includes('// The single provider response is the complete v4 contract'));
  // The general factual repair default remains the source model, not a cheaper tier.
  assert.match(supportSource(), /JSON_REPAIR_MODEL_TIER: 'utility' \| 'turn' = 'turn'/);
  assert.ok(
    llmServiceSource().includes("JSON_REPAIR_MODEL_TIER === 'turn'"),
    'repair must be able to inherit the source model',
  );
});

test('routing is applied at the single choke point, not per call site', () => {
  // Every LLM call reaches `createLlmInstance`, so resolving there is what makes the invariant hold
  // for chat, recap, repair and offline generation together.
  assert.ok(llmServiceSource().includes('resolveModelRouteInfo(aiInfo, configuredKeyTypes)'));
  assert.ok(llmServiceSource().includes('ModelRouteUnavailableError'), 'no-route must be a typed error');
  // An un-routable model fails before the provider client is built.
  const routeIndex = llmServiceSource().indexOf('resolveModelRouteInfo(aiInfo, configuredKeyTypes)');
  const clientIndex = llmServiceSource().indexOf('new ChatOpenAI');
  assert.ok(routeIndex !== -1 && clientIndex !== -1);
  assert.ok(routeIndex < clientIndex, 'the route must be resolved before any provider client is built');
});

test('the recap queues pre-flight the route before writing any durable row', () => {
  // Queue amplification happened because the missing credential was discovered in the worker, after
  // the job and pending-window rows were already written. Both enqueue paths must check first.
  for (const [name, source] of [
    ['factual', factualJobSource()],
    ['relationship', relationshipSource()],
  ] as const) {
    const guard = source.indexOf('deps.hasModelRoute');
    // Call-shaped patterns only: the deps interface declares `markPending:`/`schedule?:`, which
    // would otherwise match ahead of the guard and make this assertion meaningless.
    const write = source.search(/markPending\(|queue\.enqueue\(|options\.schedule\(/);
    assert.ok(guard !== -1, `${name} enqueue must consult hasModelRoute`);
    assert.ok(write !== -1, `${name} must still have a durable write to guard`);
    assert.ok(guard < write, `${name} must check the route before its first durable write`);
  }
  assert.ok(
    readService('recapModelRoutePreflight.ts').includes('hasModelRoute(modelInfo, configuredKeyTypes)'),
    'the pre-flight must use the shared model-first check',
  );
});

test('the pre-flight reports credential presence only and never claims remote validity', () => {
  const preflight = readService('recapModelRoutePreflight.ts');
  assert.equal(/validate|verifyKey|testKey/.test(preflight), false, 'must not validate a key against a provider');
  assert.equal(/process\.env/.test(preflight), false, 'must read the credential store, not the environment');
});

test('a historical Rofan turn model can no longer re-point the recap route', () => {
  const fromRofanTurn = resolveUtilityModelInfo('gpt-6-luna');
  assert.equal(fromRofanTurn.platform, 'direct');
  assert.equal(fromRofanTurn.model, 'gpt-6-luna');
  assert.equal(factualJobSource().includes('resolveUtilityModelInfo'), false);
  assert.equal(relationshipSource().includes('resolveUtilityModelInfo'), false);
  // The Luna label must not be what the recap model is: Terra is.
  assert.notEqual(toSemanticModelId(RECAP_GENERATION_MODEL.model), fromRofanTurn.model);
});

test('an unknown turn model can never become the recap route', () => {
  for (const unknown of [undefined, '', 'not-a-model']) {
    const resolved = resolveUtilityModelInfo(unknown);
    assert.equal(resolved.platform, BALANCED_EXTRACTION_MODEL.platform);
    assert.equal(resolved.provider, BALANCED_EXTRACTION_MODEL.provider);
  }
  const openRouterShaped = resolveUtilityModelInfo('rofan/unknown');
  assert.equal(openRouterShaped.platform, 'openrouter');
  assert.equal(
    hasModelRoute(RECAP_GENERATION_MODEL, ['openrouterApiKey']),
    true,
    'the recap route itself must stay reachable with only an OpenRouter key',
  );
});

test('turn-less utility work prefers a registered provider over the extraction fallback', () => {
  const resolved = resolveUtilityModelInfoForKeyTypes(['openrouterApiKey']);
  assert.equal(resolved.platform, 'openrouter');
  // With nothing registered the documented missing-key fallback is preserved deliberately.
  assert.equal(resolveUtilityModelInfoForKeyTypes([]).platform, BALANCED_EXTRACTION_MODEL.platform);
});

test('recap prompts and schemas stay separate across their model defaults', () => {
  const factual = factualSource();
  const relationship = relationshipSource();
  const factualSchemas = [...factual.matchAll(/const (\w*(?:Factual|ClaimBased)\w*Schema)\b/g)].map((m) => m[1]!);
  const relationshipSchemas = [...relationship.matchAll(/const (\w*Relationship\w*Schema)\b/g)].map((m) => m[1]!);
  assert.ok(factualSchemas.length > 0, 'the factual path must define its own schema(s)');
  assert.ok(relationshipSchemas.length > 0, 'the relationship path must define its own schema(s)');
  for (const name of factualSchemas) {
    assert.equal(
      relationshipSchemas.includes(name),
      false,
      `schema ${name} must not be shared between the two recap kinds`,
    );
  }
  // Sharing the model must not have merged the prompt builders.
  assert.equal(
    factual.includes('buildRelationshipAssessmentPlan'),
    false,
    'the factual path must not call the relationship planner',
  );
});
