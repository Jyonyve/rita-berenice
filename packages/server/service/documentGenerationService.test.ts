import assert from 'node:assert/strict';
import test from 'node:test';
import type { MemoryResponse } from '@rita-berenice/shared/api';
import { documentDraftRewriteSchema, generatedDocumentDraftCreateSchema } from '@rita-berenice/shared/domain';
import {
  buildDocumentSourceRefs,
  generatedDocumentSchema,
  resolveGeneratedDocumentAttribution,
  DEFAULT_DOCUMENT_ISSUER,
  DEFAULT_DOCUMENT_VIEWPOINT,
  DEFAULT_DOCUMENT_ATTRIBUTION_INSTRUCTION,
  resolveDocumentGroundingMode,
} from './documentGenerationService.js';

const memories: MemoryResponse = {
  langCode: 'kor',
  shortTermHistory: [],
  longTermHistory: [],
  relevantLore: [],
  relevantHistory: [],
};

test('document grounding is invented when the server selected no sources', () => {
  const refs = buildDocumentSourceRefs(memories);
  assert.equal(resolveDocumentGroundingMode(refs, false), 'invented');
});

test('document grounding distinguishes constrained and mixed artifacts', () => {
  const refs = { ...buildDocumentSourceRefs(memories), chatTurnIds: ['turn-1'] };
  assert.equal(resolveDocumentGroundingMode(refs, false), 'grounded');
  assert.equal(resolveDocumentGroundingMode(refs, true), 'mixed');
});

test('document generation schema requires nullable metadata for strict structured output', () => {
  const parsed = generatedDocumentSchema.parse({
    title: 'SCP object document',
    body: 'Document body',
    documentKind: null,
    issuer: null,
    viewpoint: null,
    claimMode: 'rumor',
    eventKey: 'sample_setting-incident-2',
    timelineOrder: 42,
    inWorldTime: null,
    includesInventedDetails: true,
  });

  assert.equal(parsed.documentKind, null);
  assert.equal(parsed.claimMode, 'rumor');
  assert.throws(() =>
    generatedDocumentSchema.parse({
      title: 'SCP object document',
      body: 'Document body',
      includesInventedDetails: true,
    }),
  );
});

test('document generation defaults unspecified attribution to the literal system value', () => {
  const base = generatedDocumentSchema.parse({
    title: 'Report',
    body: 'Body',
    documentKind: null,
    issuer: null,
    viewpoint: null,
    claimMode: 'report',
    eventKey: null,
    timelineOrder: null,
    inWorldTime: null,
    includesInventedDetails: false,
  });
  const resolved = resolveGeneratedDocumentAttribution(base);
  assert.equal(DEFAULT_DOCUMENT_ISSUER, '시스템');
  assert.equal(DEFAULT_DOCUMENT_VIEWPOINT, '시스템');
  assert.equal(resolved.issuer, DEFAULT_DOCUMENT_ISSUER);
  assert.equal(resolved.viewpoint, DEFAULT_DOCUMENT_VIEWPOINT);
});

test('document generation prompt semantics keep the default external and omniscient', () => {
  assert.equal(DEFAULT_DOCUMENT_ISSUER, '시스템');
  assert.equal(DEFAULT_DOCUMENT_VIEWPOINT, '시스템');
  assert.notEqual(DEFAULT_DOCUMENT_ISSUER, '전지적 외부 시스템');
  assert.match(DEFAULT_DOCUMENT_ATTRIBUTION_INSTRUCTION, /literal "시스템" for both fields/);
  assert.match(DEFAULT_DOCUMENT_ATTRIBUTION_INSTRUCTION, /omniscient external system author and viewpoint/);
  assert.match(DEFAULT_DOCUMENT_ATTRIBUTION_INSTRUCTION, /never an in-world character, institution, or narrator/);
  assert.match(DEFAULT_DOCUMENT_ATTRIBUTION_INSTRUCTION, /Explicit user-provided issuer or viewpoint is authoritative/);
});

test('document generation preserves explicitly specified attribution', () => {
  const base = generatedDocumentSchema.parse({
    title: 'Report',
    body: 'Body',
    documentKind: null,
    issuer: 'Sample Setting',
    viewpoint: 'Duty observer',
    claimMode: 'report',
    eventKey: null,
    timelineOrder: null,
    inWorldTime: null,
    includesInventedDetails: false,
  });
  const resolved = resolveGeneratedDocumentAttribution(base);
  assert.equal(resolved.issuer, 'Sample Setting');
  assert.equal(resolved.viewpoint, 'Duty observer');
});

test('document generation request requires the RAG intent before generation', () => {
  assert.equal(
    generatedDocumentDraftCreateSchema.parse({
      sessionId: 'session-1',
      requestText: 'Create a report.',
      modelName: 'model-1',
      retrievalEnabled: true,
      clientRequestId: '00000000-0000-4000-8000-000000000010',
    }).retrievalEnabled,
    true,
  );
  assert.throws(() =>
    generatedDocumentDraftCreateSchema.parse({
      sessionId: 'session-1',
      requestText: 'Create a report.',
      modelName: 'model-1',
    }),
  );
});

test('document rewrite request requires edit instruction, model, and expected revision', () => {
  const parsed = documentDraftRewriteSchema.parse({
    editInstruction: 'Make it sound like an SCP containment note.',
    modelName: 'model-1',
    expectedRevision: 3,
    clientRequestId: '00000000-0000-4000-8000-000000000011',
    retrievalEnabled: false,
    sessionId: 'forged-session',
  });

  assert.deepEqual(parsed, {
    editInstruction: 'Make it sound like an SCP containment note.',
    modelName: 'model-1',
    expectedRevision: 3,
    clientRequestId: '00000000-0000-4000-8000-000000000011',
  });
  assert.throws(() => documentDraftRewriteSchema.parse({ editInstruction: 'Make it shorter.', modelName: 'model-1' }));
});
