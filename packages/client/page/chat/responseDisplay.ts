import type { ChatEntry, ChatMessage } from '@rita-berenice/shared/domain';
import { displayLengthLimitedOpenAction } from '@rita-berenice/shared/util';

/** One display-only response projection shared by book and conversation layouts. */
export const getResponseDisplayEntries = (response: ChatMessage): ChatEntry[] =>
  response.generationStatus === 'length_limited' ? displayLengthLimitedOpenAction(response.entries) : response.entries;
