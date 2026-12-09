import assert from 'node:assert/strict';
import test from 'node:test';
import {
  withProviderAttemptRecorder,
  recordProviderAttemptStart,
  recordProviderAttemptRequest,
  recordProviderAttemptResponse,
  recordProviderAttemptMetadata,
  recordProviderAttemptFailure,
} from './providerEvidence.js';

test('operation recorder receives only bounded transport status', async () => {
  const records: unknown[] = [];
  await withProviderAttemptRecorder(
    {
      startAttempt: async (value) => {
        records.push(value);
        return 'attempt';
      },
      saveTransportRequest: async (_, value) => {
        records.push(value);
      },
      saveTransportResponse: async (_, value) => {
        records.push(value);
      },
      saveMetadata: async (_, value) => {
        records.push(value);
      },
      saveFailure: async (_, value) => {
        records.push(value);
      },
    },
    async () => {
      const id = await recordProviderAttemptStart({ rawRequestBody: 'private input', url: 'secret' });
      const capture = {
        rawRequestBody: 'private input',
        rawBody: 'private output',
        rawBodyBase64: 'private bytes',
        requestUrl: 'secret',
        status: 200,
        complete: true,
      };
      await recordProviderAttemptRequest(id, capture);
      await recordProviderAttemptResponse(id, capture);
      await recordProviderAttemptMetadata(id, { content: 'private output' });
      await recordProviderAttemptFailure(id, new Error('private error'));
    },
  );
  assert.doesNotMatch(JSON.stringify(records), /private|secret/);
  assert.deepEqual(records, [
    { status: 'started' },
    {},
    { status: 200, complete: true },
    { status: 'completed' },
    { status: 'failed' },
  ]);
});
