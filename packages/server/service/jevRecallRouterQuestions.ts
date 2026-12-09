// Centralized, human-reviewable definition of the Jev-only recall router (stage 4).
//
// There is exactly ONE direct Noul and NO lexical/semantic override anywhere: the routing decision
// is purely `probability <= ceiling ? fast : hybrid`, plus operational fallbacks. Keep the question,
// the state shape, the state limits, and the ceiling candidates here so reviewers change routing in
// one place.

/** Pinned TypeSafe/System One model. Matches the existing Jev rerank pin. */
export const JEV_RECALL_ROUTER_MODEL_PIN = 'jev-1.13.0';

/**
 * `fast` = answer from the supplied recent context only and skip long-term retrieval.
 * `hybrid` = the current production behavior (semantic + keyword retrieval).
 */
export type JevRecallRouteMode = 'fast' | 'hybrid';

/** The single question id. Ids are for code; the complete meaning lives in the question. */
export const JEV_RECALL_ROUTER_QUESTION_ID = 'needs_outside_context';

export interface JevRecallRouterTermEntry {
  term: string;
  /** Server-owned English gloss/definition when available. */
  definition?: string;
}

export interface JevRecallRouterStateInput {
  currentTurn: string;
  /** Most recent turns, oldest first; only the last three are sent. */
  recentTurns: string[];
  participantNames: string[];
  /** Canonical term entries present in the supplied context, with server-owned definitions when available. */
  termEntries: JevRecallRouterTermEntry[];
}

export interface JevRecallRouterState {
  currentTurn: string;
  recentTurns: string[];
  participantNames: string[];
  termEntries: JevRecallRouterTermEntry[];
}

export const JEV_RECALL_ROUTER_STATE_LIMITS = {
  recentTurns: 3,
  participantNames: 6,
  termEntries: 10,
  fieldChars: 600,
} as const;

const truncate = (value: string): string => {
  const limit = JEV_RECALL_ROUTER_STATE_LIMITS.fieldChars;
  if (value.length <= limit) return value;
  // Keep the beginning for context and the ending where the user's actual question or
  // instruction commonly appears, while staying within the existing character/token budget.
  const marker = '\n[…middle omitted…]\n';
  const available = limit - marker.length;
  const headLength = Math.ceil(available / 2);
  const tailLength = available - headLength;
  return `${value.slice(0, headLength)}${marker}${value.slice(-tailLength)}`;
};

/** Deterministic, bounded state. Last three non-empty turns; trimmed names/terms; deduped entries. */
export const buildJevRecallRouterState = (input: JevRecallRouterStateInput): JevRecallRouterState => {
  const seenEntries = new Set<string>();
  const termEntries: JevRecallRouterTermEntry[] = [];
  for (const entry of input.termEntries) {
    const term = truncate(entry.term.trim());
    if (!term) continue;
    const key = term.toLowerCase();
    if (seenEntries.has(key)) continue;
    seenEntries.add(key);
    const definition = entry.definition?.trim();
    termEntries.push(definition ? { term, definition: truncate(definition) } : { term });
  }
  return {
    currentTurn: truncate(input.currentTurn.trim()),
    recentTurns: input.recentTurns
      .map((turn) => truncate(turn.trim()))
      .filter(Boolean)
      .slice(-JEV_RECALL_ROUTER_STATE_LIMITS.recentTurns),
    participantNames: [...new Set(input.participantNames.map((name) => truncate(name.trim())).filter(Boolean))].slice(
      0,
      JEV_RECALL_ROUTER_STATE_LIMITS.participantNames,
    ),
    termEntries: termEntries.slice(0, JEV_RECALL_ROUTER_STATE_LIMITS.termEntries),
  };
};

/**
 * The single Noul. High probability = retrieving information outside the recent context is needed.
 * The criteria explicitly contrast the locally resolvable cases (아까/그때, names/numbers/term
 * facts already in `recentTurns`, generic chat, in-scene continuation) with the retrieval cases.
 */
export const JEV_RECALL_ROUTER_QUESTION = {
  [JEV_RECALL_ROUTER_QUESTION_ID]: {
    type: 'noul' as const,
    instructions:
      'Does answering `currentTurn` naturally and accurately require information that is NOT present in `recentTurns` (earlier events, facts, or shared history), rather than something resolvable from the recent turns and the current scene?',
    criteria: {
      true: 'Retrieval is needed: earlier facts absent from `recentTurns`; implicit long-term recall with no recall word; relationship synthesis over the whole history; an unresolved reference whose referent is not in `recentTurns`; or an exact fact (name, number, or term definition) that is absent from `recentTurns`.',
      false:
        'No retrieval is needed: 아까/그때 whose referent is already in `recentTurns`; names, numbers, or term facts already present in `recentTurns`; generic mood or small talk; or a roleplay/action continuation of the immediate scene. These can be answered from the recent turns alone.',
    },
  },
} as const;

/**
 * The ceiling accepted from the stage-4 pristine holdout (zero hybrid->fast errors, 73% fast
 * recall). Production uses exactly this value; it is not tuned on the holdout.
 */
export const JEV_RECALL_ROUTER_ACCEPTED_CEILING = 0.5;
