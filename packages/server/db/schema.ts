import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  vector,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import {
  CharacterInfo,
  ChatTurn,
  HistoryInfo,
  ProfileInfo,
  RecapInfo,
  RelationshipObservation,
  SessionInfo,
  CharacterTermInfo,
  SessionTermInfo,
  TempChatTurn,
  UserApiKeys,
  UserInfo,
  DocumentInfo,
} from '@rita-berenice/shared/domain';

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
};

export const users = pgTable(
  'users',
  {
    userId: text('user_id').primaryKey(),
    email: text('email').notNull(),
    showName: text('show_name').notNull(),
    data: jsonb('data').$type<UserInfo>().notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('users_email_unique').on(table.email),
    uniqueIndex('users_show_name_unique').on(table.showName),
  ],
);

export const credentials = pgTable('credentials', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.userId, { onDelete: 'cascade' }),
  encryptedData: text('encrypted_data').notNull(),
  ...timestamps,
});

export const authIdentities = pgTable(
  'auth_identities',
  {
    authNamespace: text('auth_namespace').notNull(),
    providerUserId: text('provider_user_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.authNamespace, table.providerUserId] }),
    uniqueIndex('auth_identities_namespace_user_unique').on(table.authNamespace, table.userId),
    index('auth_identities_user_id_idx').on(table.userId),
  ],
);

export const characters = pgTable(
  'characters',
  {
    characterId: text('character_id').primaryKey(),
    userId: text('user_id').notNull(),
    showName: text('show_name').notNull(),
    data: jsonb('data').$type<CharacterInfo>().notNull(),
    ...timestamps,
  },
  (table) => [index('characters_user_id_idx').on(table.userId), index('characters_show_name_idx').on(table.showName)],
);

export const sessions = pgTable(
  'sessions',
  {
    sessionId: text('session_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    characterId: text('character_id')
      .notNull()
      .references(() => characters.characterId, { onDelete: 'cascade' }),
    profileId: text('profile_id').notNull().default(''),
    status: text('status').notNull().default('active'),
    data: jsonb('data').$type<SessionInfo>().notNull(),
    ...timestamps,
  },
  (table) => [index('sessions_user_id_idx').on(table.userId), index('sessions_character_id_idx').on(table.characterId)],
);

export const profiles = pgTable(
  'profiles',
  {
    profileId: text('profile_id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    showName: text('show_name').notNull(),
    data: jsonb('data').$type<ProfileInfo>().notNull(),
    ...timestamps,
  },
  (table) => [
    index('profiles_user_id_idx').on(table.userId),
    uniqueIndex('profiles_session_id_unique').on(table.sessionId),
  ],
);

export const tempChatTurns = pgTable(
  'temp_chat_turns',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    userId: text('user_id').notNull(),
    data: jsonb('data').$type<TempChatTurn>().notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.sequence] }),
    index('temp_chat_turns_user_id_idx').on(table.userId),
  ],
);

export const chatTurns = pgTable(
  'chat_turns',
  {
    chatTurnId: text('chat_turn_id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    characterId: text('character_id').notNull(),
    profileId: text('profile_id').notNull(),
    userId: text('user_id').notNull(),
    sequence: integer('sequence').notNull(),
    data: jsonb('data').$type<ChatTurn>().notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('chat_turns_session_sequence_unique').on(table.sessionId, table.sequence),
    index('chat_turns_character_id_idx').on(table.characterId),
  ],
);

export const lores = pgTable(
  'lores',
  {
    loreId: text('lore_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.sessionId, { onDelete: 'cascade' }),
    loreType: text('lore_type').notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    generatedTitle: text('generated_title').notNull().default(''),
    content: text('content').notNull(),
    source: text('source'),
    retrievalEnabled: boolean('retrieval_enabled').notNull().default(false),
    keywordList: text('keyword_list')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    topicList: text('topic_list')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    entityList: text('entity_list')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    ...timestamps,
  },
  (table) => [
    index('lores_user_session_idx').on(table.userId, table.sessionId),
    index('lores_retrieval_scope_idx')
      .on(table.userId, table.sessionId, table.category)
      .where(sql`${table.retrievalEnabled} = true`),
    check('lores_type_check', sql`${table.loreType} in ('world', 'lore')`),
    check(
      'lores_world_category_check',
      sql`(${table.loreType} = 'world' and ${table.category} = 'World') or (${table.loreType} = 'lore' and ${table.category} <> 'World')`,
    ),
    check(
      'lores_session_length_check',
      sql`${table.sessionId} is null or (char_length(${table.title}) between 1 and 100 and char_length(${table.content}) between 1 and 1500)`,
    ),
  ],
);

export const loreCharacterLinks = pgTable(
  'lore_character_links',
  {
    loreId: text('lore_id')
      .notNull()
      .references(() => lores.loreId, { onDelete: 'cascade', onUpdate: 'cascade' }),
    characterId: text('character_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.loreId, table.characterId] }),
    index('lore_character_links_character_idx').on(table.characterId, table.loreId),
  ],
);

export const histories = pgTable(
  'histories',
  {
    historyId: text('history_id').primaryKey(),
    characterId: text('character_id').notNull(),
    userId: text('user_id').notNull(),
    category: text('category').notNull(),
    data: jsonb('data').$type<HistoryInfo>().notNull(),
    ...timestamps,
  },
  (table) => [index('histories_character_id_idx').on(table.characterId)],
);

export const recaps = pgTable(
  'recaps',
  {
    recapId: text('recap_id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    characterId: text('character_id').notNull(),
    userId: text('user_id').notNull(),
    recapType: text('recap_type').notNull(),
    turnStart: integer('turn_start').notNull(),
    turnEnd: integer('turn_end').notNull(),
    data: jsonb('data').$type<RecapInfo>().notNull(),
    ...timestamps,
  },
  (table) => [index('recaps_session_type_idx').on(table.sessionId, table.recapType)],
);

export const relationshipRecapPendingWindows = pgTable(
  'relationship_recap_pending_windows',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    windowStart: integer('window_start').notNull(),
    windowEnd: integer('window_end').notNull(),
    generation: integer('generation').notNull().default(0),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.windowStart] }),
    index('relationship_recap_pending_scope_idx').on(table.sessionId, table.userId, table.windowStart),
    check('relationship_recap_pending_window_check', sql`${table.windowEnd} = ${table.windowStart} + 3`),
  ],
);

export const relationshipRecapStates = pgTable(
  'relationship_recap_states',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    generation: integer('generation').notNull().default(0),
    pendingFrom: integer('pending_from'),
    pendingThrough: integer('pending_through'),
    completedThrough: integer('completed_through').notNull().default(-1),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [index('relationship_recap_states_pending_idx').on(table.pendingFrom)],
);

export const relationshipRecapAssessments = pgTable(
  'relationship_recap_assessments',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    windowStart: integer('window_start').notNull(),
    windowEnd: integer('window_end').notNull(),
    sourceTurnStart: integer('source_turn_start').notNull(),
    sourceTurnEnd: integer('source_turn_end').notNull(),
    sourceHash: text('source_hash').notNull(),
    assessmentVersion: integer('assessment_version').notNull(),
    // The chronological queue still fences normal conversation work with this generation.
    generation: integer('generation').notNull().default(0),
    revision: integer('revision').notNull().default(1),
    previousRecapId: text('previous_recap_id'),
    previousRecapUpdatedAt: timestamp('previous_recap_updated_at', { withTimezone: true, mode: 'string' }),
    previousRecapHash: text('previous_recap_hash'),
    previousObservationHash: text('previous_observation_hash'),
    observation: jsonb('observation').$type<RelationshipObservation | null>(),
    legacyContract: jsonb('legacy_contract'),
    outcome: text('outcome').notNull(),
    recapId: text('recap_id'),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'string' }).notNull(),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true, mode: 'string' }),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.windowStart] }),
    index('relationship_recap_assessment_scope_idx').on(table.sessionId, table.userId, table.windowStart),
    check(
      'relationship_recap_assessment_window_check',
      sql`${table.assessmentVersion} = 0 or (${table.windowStart} >= 0 and ${table.windowStart} % 4 = 0 and ${table.windowEnd} = ${table.windowStart} + 3 and ${table.sourceTurnStart} >= 0 and ${table.sourceTurnStart} <= ${table.windowStart} and ${table.sourceTurnEnd} = ${table.windowEnd} and ${table.revision} > 0)`,
    ),
    check(
      'relationship_recap_assessment_outcome_check',
      sql`(${table.outcome} = 'changed' and ${table.recapId} is not null)
        or (${table.outcome} in ('unchanged', 'uncertain', 'no_signal') and ${table.recapId} is null)`,
    ),
  ],
);

/** A local edit intent is committed with the original source write, before enrichment. */
export const recapEditIntents = pgTable(
  'recap_edit_intents',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    windowStart: integer('window_start').notNull(),
    windowEnd: integer('window_end').notNull(),
    revision: integer('revision').notNull().default(1),
    purpose: text('purpose').notNull().default('local_edit'),
    editedSources: jsonb('edited_sources').$type<Record<string, string>>().notNull(),
    status: text('status').notNull().default('awaiting_finalization'),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.windowStart] }),
    check(
      'recap_edit_window_check',
      sql`${table.windowStart} >= 0 and ${table.windowStart} % 4 = 0 and ${table.windowEnd} = ${table.windowStart} + 3`,
    ),
    check('recap_edit_revision_check', sql`${table.revision} > 0`),
  ],
);

export const recapModelBudgets = pgTable(
  'recap_model_budgets',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    windowStart: integer('window_start').notNull(),
    kind: text('kind').notNull(),
    inputVersion: text('input_version').notNull(),
    requests: integer('requests').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.windowStart, table.kind, table.inputVersion] }),
    check('recap_model_budgets_kind_check', sql`${table.kind} in ('factual', 'relationship')`),
    check('recap_model_budgets_requests_check', sql`${table.requests} between 1 and 3`),
  ],
);

export const documents = pgTable(
  'documents',
  {
    documentId: text('document_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    characterId: text('character_id')
      .notNull()
      .references(() => characters.characterId, { onDelete: 'cascade' }),
    origin: text('origin').notNull(),
    status: text('status').notNull().default('draft'),
    retrievalEnabled: boolean('retrieval_enabled').notNull().default(false),
    data: jsonb('data').$type<DocumentInfo>().notNull(),
    ...timestamps,
  },
  (table) => [
    index('documents_user_session_idx').on(table.userId, table.sessionId),
    index('documents_retrieval_idx').on(table.userId, table.sessionId, table.status, table.retrievalEnabled),
    check('documents_origin_check', sql`${table.origin} in ('manual', 'generated')`),
    check('documents_status_check', sql`${table.status} in ('draft', 'approved', 'archived')`),
    check(
      'documents_retrieval_requires_approval_check',
      sql`not ${table.retrievalEnabled} or ${table.status} = 'approved'`,
    ),
  ],
);

export const documentRequestClaims = pgTable(
  'document_request_claims',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    clientRequestId: text('client_request_id').notNull(),
    mode: text('mode').notNull(),
    fingerprint: text('fingerprint').notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('document_request_claims_owner_id_unique').on(table.userId, table.sessionId, table.clientRequestId),
    check('document_request_claims_mode_check', sql`${table.mode} in ('instant', 'batch')`),
  ],
);

export const documentGenerationRequests = pgTable(
  'document_generation_requests',
  {
    requestKey: text('request_key').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    characterId: text('character_id')
      .notNull()
      .references(() => characters.characterId, { onDelete: 'cascade' }),
    clientRequestId: text('client_request_id').notNull(),
    inputFingerprint: text('input_fingerprint').notNull(),
    replayPayload: jsonb('replay_payload'),
    status: text('status').notNull(),
    providerRequest: jsonb('provider_request'),
    operationKind: text('operation_kind').generatedAlwaysAs(
      sql`case when provider_request->>'operation' = 'rewrite' then 'rewrite' else 'generate' end`,
    ),
    rawProviderRequest: text('raw_provider_request'),
    rawProviderResponse: text('raw_provider_response'),
    rawModelOutput: text('raw_model_output'),
    providerMetadata: jsonb('provider_metadata'),
    providerAttempts: jsonb('provider_attempts').notNull().default([]),
    error: jsonb('error'),
    previousRequestKey: text('previous_request_key'),
    documentId: text('document_id'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('document_generation_requests_owner_request_unique').on(
      table.userId,
      table.sessionId,
      table.clientRequestId,
    ),
    uniqueIndex('document_generation_requests_parent_unique')
      .on(table.previousRequestKey)
      .where(sql`${table.previousRequestKey} is not null`),
    index('document_generation_requests_status_idx').on(table.status, table.updatedAt),
    index('document_generation_requests_history_idx').on(
      table.userId,
      table.sessionId,
      table.characterId,
      table.createdAt,
      table.clientRequestId,
    ),
    index('document_generation_requests_scope_fingerprint_idx').on(
      table.userId,
      table.sessionId,
      table.inputFingerprint,
    ),
    check(
      'document_generation_requests_status_check',
      sql`${table.status} in ('prepared', 'provider_started', 'response_saved', 'completed', 'outcome_unknown', 'provider_failed')`,
    ),
  ],
);

export const documentBatchPreparations = pgTable(
  'document_batch_preparations',
  {
    preparationId: text('preparation_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    characterId: text('character_id')
      .notNull()
      .references(() => characters.characterId, { onDelete: 'cascade' }),
    clientRequestId: text('client_request_id').notNull(),
    operation: text('operation').notNull(),
    fingerprint: text('fingerprint').notNull(),
    previousRequestId: text('previous_request_id'),
    input: jsonb('input').notNull(),
    status: text('status').notNull(),
    batchId: text('batch_id'),
    ...timestamps,
  },
  (table) => [
    index('document_batch_preparations_scope_idx').on(table.userId, table.sessionId, table.fingerprint),
    index('document_batch_preparations_history_idx').on(
      table.userId,
      table.sessionId,
      table.characterId,
      table.createdAt,
      table.clientRequestId,
    ),
    check(
      'document_batch_preparations_status_check',
      sql`${table.status} in ('prepared', 'preparing', 'registered', 'outcome_unknown')`,
    ),
  ],
);

export const documentBatchPreparationAliases = pgTable(
  'document_batch_preparation_aliases',
  {
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull(),
    clientRequestId: text('client_request_id').notNull(),
    preparationId: text('preparation_id')
      .notNull()
      .references(() => documentBatchPreparations.preparationId, { onDelete: 'cascade' }),
  },
  (table) => [
    uniqueIndex('document_batch_preparation_aliases_request_unique').on(
      table.userId,
      table.sessionId,
      table.clientRequestId,
    ),
  ],
);

export const terms = pgTable(
  'terms',
  {
    termId: text('term_id').primaryKey(),
    termType: text('term_type').notNull(),
    scopeId: text('scope_id').notNull(),
    characterId: text('character_id').notNull(),
    sessionId: text('session_id'),
    koreanTerm: text('korean_term').notNull(),
    englishTerm: text('english_term').notNull(),
    data: jsonb('data').$type<CharacterTermInfo | SessionTermInfo>().notNull(),
    ...timestamps,
  },
  (table) => [
    index('terms_character_id_idx').on(table.characterId),
    index('terms_session_id_idx').on(table.sessionId),
    uniqueIndex('terms_scope_korean_unique').on(table.termType, table.scopeId, table.koreanTerm),
  ],
);

export const finalizationJobs = pgTable(
  'finalization_jobs',
  {
    jobId: text('job_id').primaryKey(),
    sessionId: text('session_id').notNull(),
    sequence: integer('sequence').notNull(),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    input: jsonb('input').notNull(),
    result: jsonb('result').$type<ChatTurn>(),
    error: text('error'),
    // Nullable and additive: existing rows keep their history, and a job that never hit an
    // actionable failure simply has none. `error` alone could not tell a missing API key
    // apart from any other failure without matching on message text.
    errorCode: text('error_code'),
    keyType: text('key_type'),
    // How many times a startup resume has already picked this job back up. A job that fails
    // for a permanent reason - quota exhausted, a revoked key - would otherwise be retried on
    // every single restart forever, spending real money each time.
    resumeCount: integer('resume_count').notNull().default(0),
    lockedAt: timestamp('locked_at', { withTimezone: true, mode: 'string' }),
    ...timestamps,
  },
  (table) => [
    index('finalization_jobs_status_idx').on(table.status, table.updatedAt),
    uniqueIndex('finalization_jobs_session_sequence_unique').on(table.sessionId, table.sequence),
  ],
);

/** Durable ancillary work. Payloads contain source data, never provider credentials. */
export const backgroundJobs = pgTable(
  'background_jobs',
  {
    jobId: text('job_id').primaryKey(),
    kind: text('kind').notNull(),
    input: jsonb('input').notNull(),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    result: jsonb('result'),
    error: text('error'),
    leaseToken: text('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'string' }),
    ...timestamps,
  },
  (table) => [index('background_jobs_claim_idx').on(table.kind, table.status, table.leaseUntil)],
);

/** Durable, owner-scoped document generation batch metadata. Request snapshots are private evidence. */
export const documentBatchJobs = pgTable(
  'document_batch_jobs',
  {
    batchId: text('batch_id').primaryKey(),
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull(),
    operation: text('operation').notNull(),
    platform: text('platform').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    status: text('status').notNull(),
    clientRequestId: text('client_request_id').notNull(),
    externalBatchId: text('external_batch_id'),
    submitIntentAt: timestamp('submit_intent_at', { withTimezone: true, mode: 'string' }),
    workerSequence: integer('worker_sequence').notNull().default(0),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true, mode: 'string' }),
    recoveryDeadlineAt: timestamp('recovery_deadline_at', { withTimezone: true, mode: 'string' }),
    consecutiveFailureCount: integer('consecutive_failure_count').notNull().default(0),
    retryDisposition: text('retry_disposition').notNull().default('none'),
    failureKind: text('failure_kind').notNull().default('none'),
    notificationAcknowledgedAt: timestamp('notification_acknowledged_at', { withTimezone: true, mode: 'string' }),
    terminalAt: timestamp('terminal_at', { withTimezone: true, mode: 'string' }),
    errorSummary: text('error_summary'),
    modelSnapshot: jsonb('model_snapshot').notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('document_batch_jobs_user_request_unique').on(table.userId, table.clientRequestId),
    index('document_batch_jobs_owner_created_idx').on(table.userId, table.createdAt),
    index('document_batch_jobs_pending_idx').on(table.status, table.updatedAt),
  ],
);

/** Wire evidence survives deletion of batch jobs and must not cascade with them. */
export const documentBatchWireEvents = pgTable(
  'document_batch_wire_events',
  {
    batchId: text('batch_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    phase: text('phase').notNull(),
    event: jsonb('event').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('document_batch_wire_events_attempt_phase_unique').on(table.attemptId, table.phase),
    index('document_batch_wire_events_batch_created_idx').on(table.batchId, table.createdAt),
  ],
);

/** One item row per provider request, keyed independently of provider result ordering. */
export const documentBatchItems = pgTable(
  'document_batch_items',
  {
    itemId: text('item_id').primaryKey(),
    batchId: text('batch_id')
      .notNull()
      .references(() => documentBatchJobs.batchId, { onDelete: 'cascade' }),
    status: text('status').notNull().default('queued'),
    promptSnapshot: jsonb('prompt_snapshot').notNull(),
    schemaSnapshot: jsonb('schema_snapshot').notNull(),
    inputSnapshot: jsonb('input_snapshot').notNull(),
    sourceRefsSnapshot: jsonb('source_refs_snapshot').notNull(),
    originalDocumentId: text('original_document_id'),
    originalRevision: integer('original_revision'),
    providerResult: jsonb('provider_result'),
    rawOutput: text('raw_output'),
    errorSummary: text('error_summary'),
    failureKind: text('failure_kind').notNull().default('none'),
    appliedDocumentId: text('applied_document_id'),
    ...timestamps,
  },
  (table) => [
    index('document_batch_items_parent_idx').on(table.batchId),
    uniqueIndex('document_batch_items_parent_item_unique').on(table.batchId, table.itemId),
  ],
);

export const memoryEmbeddings = pgTable(
  'memory_embeddings',
  {
    embeddingId: text('embedding_id').primaryKey(),
    sourceType: text('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    contentType: text('content_type').notNull(),
    userId: text('user_id').notNull(),
    characterId: text('character_id'),
    sessionId: text('session_id'),
    content: text('content').notNull(),
    contentHash: text('content_hash').notNull(),
    embeddingModel: text('embedding_model').notNull(),
    embeddingVersion: integer('embedding_version').notNull().default(1),
    // Native 3072-dimension output of text-embedding-3-large, stored as float32 `vector`.
    //
    // pgvector refuses to build an HNSW or IVFFlat index on a `vector` column above 2000
    // dimensions ("column cannot have more than 2000 dimensions for hnsw index", verified on
    // pgvector 0.8.x and confirmed for production's 0.8.0), so the index below is built over a
    // halfvec *expression* on the same column. That keeps full float32 precision at rest and still
    // gives an ANN index; the search query must use the identical expression to reach it.
    embedding: vector('embedding', { dimensions: 3072 }).notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (table) => [
    index('memory_embeddings_source_idx').on(table.sourceType, table.sourceId),
    index('memory_embeddings_session_idx').on(table.sessionId),
    index('memory_embeddings_character_idx').on(table.characterId),
    // Expression index: float32 storage, halfvec index. Retrieval orders by
    // `embedding::halfvec(3072) <=> $1::halfvec(3072)`, which is the only form that uses this index;
    // an uncast comparison falls back to a sequential scan.
    // The literal 3072 must stay in step with `EMBEDDING_DIMENSIONS` in the embedding service and
    // with the column's own `dimensions`; a schema test asserts all three agree.
    index('memory_embeddings_hnsw_idx').using('hnsw', sql`(${table.embedding}::halfvec(3072)) halfvec_cosine_ops`),
  ],
);

export type DatabaseSchema = {
  users: typeof users;
  credentials: typeof credentials;
  authIdentities: typeof authIdentities;
  characters: typeof characters;
  sessions: typeof sessions;
  profiles: typeof profiles;
  tempChatTurns: typeof tempChatTurns;
  chatTurns: typeof chatTurns;
  lores: typeof lores;
  loreCharacterLinks: typeof loreCharacterLinks;
  histories: typeof histories;
  recaps: typeof recaps;
  relationshipRecapPendingWindows: typeof relationshipRecapPendingWindows;
  relationshipRecapStates: typeof relationshipRecapStates;
  relationshipRecapAssessments: typeof relationshipRecapAssessments;
  recapEditIntents: typeof recapEditIntents;
  recapModelBudgets: typeof recapModelBudgets;
  documents: typeof documents;
  terms: typeof terms;
  finalizationJobs: typeof finalizationJobs;
  memoryEmbeddings: typeof memoryEmbeddings;
  backgroundJobs: typeof backgroundJobs;
};
