import { isDeepStrictEqual } from 'node:util';
import { ApiError, ChatMessageSet, ChatTurn, ChatTurnCdo } from '@rita-berenice/shared/domain';

const candidateMatches = (input: ChatTurnCdo, candidate: ChatMessageSet): boolean =>
  input.request.actionKind === candidate.request.actionKind &&
  isDeepStrictEqual(input.request.entries, candidate.request.entries) &&
  isDeepStrictEqual(input.response.entries, candidate.response.entries);

const storedTurnMatches = (input: ChatTurnCdo, stored: ChatTurn): boolean =>
  input.request.actionKind === stored.request.actionKind &&
  isDeepStrictEqual(input.request.entries, stored.request.entries) &&
  isDeepStrictEqual(input.response.entries, stored.response.entries);

export const bindFinalizationToStoredTurn = (input: ChatTurnCdo, stored: ChatTurn): ChatTurnCdo | undefined => {
  if (!storedTurnMatches(input, stored)) return undefined;
  const { tempSetNo: _tempSetNo, ...finalizationInput } = input;
  return { ...finalizationInput, response: { ...finalizationInput.response, tracker: stored.response.tracker } };
};

/** Replace browser tracker data with the selected candidate's durable server copy. */
export const bindFinalizationToTempCandidate = (input: ChatTurnCdo, candidates: ChatMessageSet[]): ChatTurnCdo => {
  const selected =
    input.tempSetNo !== undefined
      ? candidates.find((candidate) => candidate.setNo === input.tempSetNo && candidateMatches(input, candidate))
      : (() => {
          const matches = candidates.filter((candidate) => candidateMatches(input, candidate));
          const trackerVariants = new Set(matches.map((candidate) => JSON.stringify(candidate.response.tracker)));
          if (trackerVariants.size > 1)
            throw new ApiError(409, 'Select the temporary response again before finalizing.');
          return matches[0];
        })();
  if (!selected) throw new ApiError(409, 'The selected temporary response changed. Reload before finalizing.');
  const { tempSetNo: _tempSetNo, ...finalizationInput } = input;
  return {
    ...finalizationInput,
    response: { ...finalizationInput.response, tracker: selected.response.tracker },
  };
};
