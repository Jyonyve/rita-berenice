// Add this to shared/domain/session/sessionInterfaces.ts

import { METADATA_TYPES } from '../../config/constants.js';

export type SessionContentPolicy = 'general' | 'adult';

/** A trusted, versioned tracker layout resolved from the shared preset catalog. */
export interface TrackerDefinition {
  id: string;
  name: string;
  version: string;
  fields: TrackerFieldDefinition[];
  htmlTemplate: string;
}

export interface TrackerFieldDefinition {
  /** Stable identifier used by the output schema and template placeholders. */
  key: string;
  label: string;
  instruction: string;
  /** Percent fields are emitted as numeric strings and can only enter CSS via {{percent:key}}. */
  presentation?: 'text' | 'percent';
}

export type TrackerValues = Record<string, string>;

export interface TrackerDefinitionReference {
  id: string;
  name: string;
  version: string;
}

/** Version-pinned reference stored with a candidate/finalized response for stable history rendering. */
export interface ConversationTracker {
  preset: TrackerDefinitionReference;
  characterName: string;
  userName: string;
  status: 'complete' | 'unavailable';
  values?: TrackerValues;
}

export interface SessionMetadata {
  sessionId: string; // Unique ID for the session (e.g., a UUID)
  userId: string; // Foreign key to the User who owns this session
  profileId: string;
  characterId: string; // Foreign key to the Character in this session
  title: string; // User-editable or auto-generated title
  createdAt: string; // ISO 8601 timestamp
  updatedAt: string; // ISO 8601 timestamp of the last message
  messageCount: number; // Total number of turns/messages
  status: 'active' | 'archived'; // Lifecycle status
  type: typeof METADATA_TYPES.SESSION;
}

export interface SessionDocument {
  lastCharMessage: string;
  userNote: string;
  contentPolicy?: SessionContentPolicy;
  /** Optional trusted preset id; the server resolves it from the shared catalog. */
  trackerPresetId?: string;
}
export type SessionInfo = SessionMetadata & SessionDocument;

// This type defines the data needed to create a new session.
export type SessionCdo = Pick<SessionInfo, 'userId' | 'characterId' | 'lastCharMessage'>;
