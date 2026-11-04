import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SUFFIX,
  buildCharacterId,
  buildCharacterTermId,
  buildChatTurnId,
  buildChatTurnIndexId,
  buildCredentialId,
  buildDocumentId,
  buildHistoryId,
  buildHistoryIndexId,
  buildLoreId,
  buildLoreIndexId,
  buildMessageId,
  buildProfileId,
  buildRecapId,
  buildRecapIndexId,
  buildRelationshipRecapId,
  buildSessionId,
  buildSessionTermId,
  buildStoryId,
  buildTempChatTurnId,
} from './buildIdUtils.js';
import { parseMessageId, parseProfileId, parseSessionId } from './parseUtils.js';

/**
 * Independent fixed-string fixtures.
 *
 * These literals are deliberately NOT derived from the builders under test, so a change to a
 * builder cannot silently move the expectation with it. They mirror the shapes observed in the
 * generic fixed fixtures for the ID format.
 */
const FIXTURES = {
  characterName: 'samplecharacter',
  variant: 'spinoff',
  characterId: 'samplecharacter_spinoff',
  sessionId: 'samplecharacter_spinoff_11111111',
  userId: '11111111-1111-4111-8111-111111111111',
  userIdWithDelimiter: 'tenant_a1b2c3',
  profileId: 'samplecharacter_spinoff_11111111_11111111-1111-4111-8111-111111111111',
  legacySessionId: 'legacy_original_1234abcd',
} as const;

const NANOID = /^[0-9A-Za-z]+$/;

// --- Grammar constants -------------------------------------------------------

test('ID suffix constants keep their exact stored spelling', () => {
  assert.equal(SUFFIX.REQUEST, 'request');
  assert.equal(SUFFIX.RESPONSE, 'response');
  assert.equal(SUFFIX.TURN, 'turn');
  assert.equal(SUFFIX.TEMP, 'temp');
  assert.equal(SUFFIX.RECAP, 'recap');
  assert.equal(SUFFIX.RELATIONSHIP, 'relationship');
  assert.equal(SUFFIX.LORE, 'lore');
  assert.equal(SUFFIX.HISTORY, 'history');
  assert.equal(SUFFIX.TERM, 'term');
  assert.equal(SUFFIX.CREDENTIAL, 'credential');
  assert.equal(SUFFIX.DOCUMENT, 'document');
  // Compatibility quirk: the story suffix contains a literal leading space and must not be "fixed".
  assert.equal(SUFFIX.STORY, ' story');
});

// --- build/parse fixed strings ----------------------------------------------

test('session, message, turn, and recap builders emit the documented fixed strings', () => {
  assert.equal(buildMessageId(FIXTURES.sessionId, 0, 'request'), 'samplecharacter_spinoff_11111111_0_request');
  assert.equal(buildMessageId(FIXTURES.sessionId, 7, 'response'), 'samplecharacter_spinoff_11111111_7_response');
  assert.equal(buildChatTurnId(FIXTURES.sessionId, 0), 'samplecharacter_spinoff_11111111_0_turn');
  assert.equal(buildTempChatTurnId(FIXTURES.sessionId, 0), 'samplecharacter_spinoff_11111111_0_temp');
  assert.equal(buildRecapId(FIXTURES.sessionId, 0, 3), 'samplecharacter_spinoff_11111111_0_3_recap');
  assert.equal(
    buildRelationshipRecapId(FIXTURES.sessionId, 16, 19),
    'samplecharacter_spinoff_11111111_16to19_relationship',
  );
});

test('identity builders emit the documented fixed strings', () => {
  assert.equal(buildCredentialId('user1'), 'user1_credential');
  assert.equal(buildCharacterId(FIXTURES.characterName, FIXTURES.variant), FIXTURES.characterId);
  assert.equal(buildProfileId(FIXTURES.sessionId, FIXTURES.userId), FIXTURES.profileId);
  assert.equal(
    buildProfileId(FIXTURES.sessionId, FIXTURES.userIdWithDelimiter),
    'samplecharacter_spinoff_11111111_tenant_a1b2c3',
  );
});

test('buildStoryId preserves the legacy leading-space suffix', () => {
  assert.equal(buildStoryId(FIXTURES.sessionId), 'samplecharacter_spinoff_11111111_ story');
  assert.equal(buildStoryId(FIXTURES.sessionId, 'NSFW'), 'samplecharacter_spinoff_11111111_ story_NSFW');
});

// --- random-format assertions ------------------------------------------------

test('random components use the alphanumeric alphabet with documented lengths', () => {
  assert.match(buildCharacterId('solo'), /^solo_[0-9A-Za-z]{8}$/);
  assert.match(buildLoreId('user1'), /^user1_[0-9A-Za-z]{4}_lore$/);
  assert.match(buildHistoryId('user1'), /^user1_[0-9A-Za-z]{4}_history$/);
  assert.match(buildDocumentId(FIXTURES.sessionId), /^samplecharacter_spinoff_11111111_[0-9A-Za-z]{8}_document$/);
  assert.match(buildCharacterTermId(FIXTURES.characterId), /^samplecharacter_spinoff_[0-9A-Za-z]{4}_character_term$/);
  assert.match(
    buildSessionTermId(FIXTURES.sessionId),
    /^samplecharacter_spinoff_11111111_[0-9A-Za-z]{4}_session_term$/,
  );
});

test('buildSessionId embeds a three-token character id and an eight-character nanoid', () => {
  const sessionId = buildSessionId(FIXTURES.characterId);
  assert.match(sessionId, /^samplecharacter_spinoff_[0-9A-Za-z]{8}$/);
  assert.equal(sessionId.split('_').length, 3);
  assert.match(sessionId.split('_')[2] ?? '', NANOID);
});

test('index builders normalize content types and append a four-character nanoid', () => {
  const chatTurnId = buildChatTurnId(FIXTURES.sessionId, 0);
  assert.match(
    buildChatTurnIndexId(chatTurnId, 'RELATIONSHIP_SHIFT'),
    /^samplecharacter_spinoff_11111111_0_turn_relationship-shift_[0-9A-Za-z]{4}$/,
  );
  assert.match(
    buildChatTurnIndexId(chatTurnId, 'USER_EMOTION_NUANCE'),
    /^samplecharacter_spinoff_11111111_0_turn_user-emotion-nuance_[0-9A-Za-z]{4}$/,
  );
  assert.match(buildLoreIndexId('user1_ab12_lore', 'KEYWORD'), /^user1_ab12_lore_keyword_[0-9A-Za-z]{4}$/);
  assert.match(
    buildHistoryIndexId('user1_ab12_history', 'AFFECTED_CHARACTER'),
    /^user1_ab12_history_affected-character_[0-9A-Za-z]{4}$/,
  );
  assert.match(buildRecapIndexId('recap_turn_id', 'RECAP_FLAG'), /^recap_turn_id_recap-flag_[0-9A-Za-z]{4}$/);
});

// --- parseSessionId ----------------------------------------------------------

test('parseSessionId round-trips canonical and legacy session ids', () => {
  assert.deepEqual(parseSessionId(FIXTURES.sessionId), {
    charName: 'samplecharacter',
    variant: 'spinoff',
    uuid: '11111111',
    characterId: 'samplecharacter_spinoff',
  });

  assert.deepEqual(parseSessionId(FIXTURES.legacySessionId), {
    charName: 'legacy',
    variant: 'original',
    uuid: '1234abcd',
    characterId: 'legacy_original',
  });

  const roundTripped = parseSessionId(buildSessionId(buildCharacterId('sample', 'demo')));
  assert.equal(roundTripped.characterId, 'sample_demo');
  assert.match(roundTripped.uuid, NANOID);
});

test('parseSessionId reconstructs characterId without minting a new variant', () => {
  const parsed = parseSessionId(FIXTURES.sessionId);
  assert.equal(parsed.characterId, buildCharacterId(FIXTURES.characterName, FIXTURES.variant));
  assert.equal(parsed.characterId, 'samplecharacter_spinoff');
});

test('parseSessionId preserves an underscore-containing uuid tail', () => {
  const parsed = parseSessionId('samplecharacter_spinoff_legacy_uuid');
  assert.equal(parsed.charName, 'samplecharacter');
  assert.equal(parsed.variant, 'spinoff');
  assert.equal(parsed.uuid, 'legacy_uuid');
  assert.equal(parsed.characterId, 'samplecharacter_spinoff');
});

test('parseSessionId rejects ids that are missing or have empty components', () => {
  assert.throws(() => parseSessionId(''));
  assert.throws(() => parseSessionId('samplecharacter'));
  assert.throws(() => parseSessionId('samplecharacter_spinoff'));
  assert.throws(() => parseSessionId('samplecharacter_spinoff_'));
  assert.throws(() => parseSessionId('_spinoff_11111111'));
  assert.throws(() => parseSessionId('samplecharacter__11111111'));
});

// --- parseProfileId ----------------------------------------------------------

test('parseProfileId round-trips canonical and delimiter-containing user ids', () => {
  assert.deepEqual(parseProfileId(FIXTURES.profileId), {
    sessionId: FIXTURES.sessionId,
    userId: FIXTURES.userId,
  });

  const withDelimiter = buildProfileId(FIXTURES.sessionId, FIXTURES.userIdWithDelimiter);
  assert.equal(withDelimiter, 'samplecharacter_spinoff_11111111_tenant_a1b2c3');
  assert.deepEqual(parseProfileId(withDelimiter), {
    sessionId: FIXTURES.sessionId,
    userId: FIXTURES.userIdWithDelimiter,
  });
});

test('parseProfileId rejects ids without a complete session prefix and user id', () => {
  assert.throws(() => parseProfileId(''));
  assert.throws(() => parseProfileId('samplecharacter_spinoff'));
  assert.throws(() => parseProfileId('samplecharacter_spinoff_11111111'));
  assert.throws(() => parseProfileId('samplecharacter_spinoff_11111111_'));
});

// --- parseMessageId ----------------------------------------------------------

test('parseMessageId round-trips canonical request and response suffixes', () => {
  assert.deepEqual(parseMessageId(buildMessageId(FIXTURES.sessionId, 0, 'request')), {
    sessionId: FIXTURES.sessionId,
    sequence: 0,
    type: 'request',
  });
  assert.deepEqual(parseMessageId('samplecharacter_spinoff_11111111_42_response'), {
    sessionId: FIXTURES.sessionId,
    sequence: 42,
    type: 'response',
  });
});

test('parseMessageId keeps legacy single-token session prefixes', () => {
  assert.deepEqual(parseMessageId('legacyuuid_7_request'), {
    sessionId: 'legacyuuid',
    sequence: 7,
    type: 'request',
  });
});

test('parseMessageId enforces nonnegative safe-integer sequences', () => {
  assert.equal(parseMessageId(`${FIXTURES.sessionId}_0_request`).sequence, 0);
  assert.equal(
    parseMessageId(`${FIXTURES.sessionId}_${Number.MAX_SAFE_INTEGER}_request`).sequence,
    Number.MAX_SAFE_INTEGER,
  );
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}_-1_request`));
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}_1.5_request`));
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}_abc_request`));
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}__request`));
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}_${Number.MAX_SAFE_INTEGER + 1}_request`));
});

test('parseMessageId rejects unknown or malformed message suffixes', () => {
  assert.throws(() => parseMessageId(''));
  assert.throws(() => parseMessageId('samplecharacter_spinoff_0'));
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}_0_turn`));
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}_0_REQUEST`));
  assert.throws(() => parseMessageId(`${FIXTURES.sessionId}_0_`));
});

// --- numeric boundary builders ----------------------------------------------

test('numeric builders preserve zero and large finite turn boundaries verbatim', () => {
  assert.equal(buildChatTurnId(FIXTURES.sessionId, 0), 'samplecharacter_spinoff_11111111_0_turn');
  assert.equal(
    buildChatTurnId(FIXTURES.sessionId, Number.MAX_SAFE_INTEGER),
    `samplecharacter_spinoff_11111111_${Number.MAX_SAFE_INTEGER}_turn`,
  );
  assert.equal(buildRecapId(FIXTURES.sessionId, 0, 3), 'samplecharacter_spinoff_11111111_0_3_recap');
  assert.equal(
    buildRelationshipRecapId(FIXTURES.sessionId, 0, 19),
    'samplecharacter_spinoff_11111111_0to19_relationship',
  );
});

// --- authority boundary ------------------------------------------------------

test('syntax parsers accept syntactically valid ids without asserting ownership or existence', () => {
  // Parsers validate shape only; the database record remains the authority for existence and owner.
  assert.equal(parseProfileId('ghost_character_deadbeef_unknown-user').sessionId, 'ghost_character_deadbeef');
  assert.equal(parseProfileId('ghost_character_deadbeef_unknown-user').userId, 'unknown-user');
  assert.equal(parseMessageId('ghost_character_deadbeef_3_request').sessionId, 'ghost_character_deadbeef');
  assert.equal(parseSessionId('ghost_character_deadbeef').characterId, 'ghost_character');
});
