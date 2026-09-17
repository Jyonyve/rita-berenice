/** Unicode code points, without normalization or trimming; includes spaces and punctuation. */
export const FACTUAL_LENGTH_POLICY = 'factual-codepoints-1200-v2';
export const factualPropositionInstructions = `축약 전후 각 핵심 절의 행위자·동사·대상·부정·조건을 대조한다. 대상별로 서로 다른 동사가 있으면 각각 남기고 명사 나열 하나로 합치지 않는다. 소유자나 대상을 생략해 행위 방향이 달라지지 않게 한다. 행위를 억제한 것과 실행한 것, 기존 상태가 유지되는 것과 새 변화가 일어난 것을 구별한다. 원문의 조건절을 일반적인 다른 조건으로 바꾸지 않는다. 한 발화 안에서 앞말을 끊고 ‘아니’, ‘정정하면’ 같은 표현으로 주어·대상·조건을 고치면, 취소된 앞 절을 유효한 주장이나 병렬 조건으로 남기지 않고 최종 수정만 보존한다. 무엇이 취소됐는지 불명확하면 임의로 합치지 말고 그 불확실성을 유지한다. 누가 생각하거나 추정했는지 명시되지 않은 서술은 특정 인물의 인지 항목으로 옮기지 않는다. 근거 발췌와 중간 초안도 오류가 있을 수 있으므로 원문 전체의 주어와 앞뒤 절을 우선한다.
이번 창에 직접 서술된 기존 관계·과거사·지식·속마음도 이 창의 사실 근거다. 현재 행동의 동기나 해석을 바꾸는 정보를 과거에 생겼거나 내면이라는 이유로 제외하지 않는다. 서술이 확정한 사실을 추정으로 격하하지 않고, 말로 표명한 감정과 서술로 확인된 실제 반응이 다르면 그 대상과 대비를 함께 남긴다.
관계와 대상의 동일성/차이, 중요한 감정의 대상·직접 원인, 수용/거절, 결정과 행동 상태를 먼저 보존한다. 이를 위한 예산보다 시선 이동·몸짓·감각 수식·반복 배경 설명을 우선하지 않는다. 인물의 중요성은 세션 참가자 순서가 아니라 현재 결정·관계·해석에 미치는 영향으로 판단한다. 중요한 정보를 '동요했다','흥미로워했다','확인했다'처럼 대상과 이유를 잃는 추상어 하나로 대체하지 않는다.`;
export const factualGroundingInstructions = `Before finalizing each clause, check the source's actor -> action -> recipient/object and preserve its direction in Korean. A asking B is not A receiving a request from B. Do not attach an emotion to both people when only one is its target.
Check speech status: words explicitly kept inside a person's mind are thoughts, not a spoken request, confession or promise. Preserve nearby qualifications and negations instead of summarizing an isolated quotation.
Use a speech verb such as said, revealed, answered or promised only when that proposition is supported by dialogue spoken by that person. Information found only in action or narration must remain narrated fact, knowledge or thought even when nearby dialogue partially overlaps it. If compression would blur that boundary, state the fact without a speech verb.
Track knowledge separately for each person: a narrator's fact is not automatically known to every person. Preserve explicit ignorance, limited observation and uncertainty when they explain behavior or boundaries.
Preserve the distinct relational meaning of important emotional transitions, not just positive or negative mood. Merge synonymous feelings, not different feelings or changes in how someone regards another person.
When the source explicitly lists multiple important feelings together, preserve each distinct feeling; do not keep only the final item. Narrator explanations and counterfactuals must not become a person's thoughts or knowledge without source support.
Check event order within combined entries: do not move completion ahead of its prerequisites or intervening actions. Preparation, intention and imagined outcomes are not completed events.
For intimate or violent scenes, use non-graphic event descriptions while preserving actors, consent or refusal, harm, and important emotional changes; do not reproduce erotic mechanics.
동사마다 붙은 대상·방향 표현과 조사를 보존한다. 서로 이어진 동작이라도 한 동작의 대상을 다른 동작에 옮기지 않는다. 원문이 대상을 생략했다면 별도 근거 없이 고유명사로 채우지 않는다. 주어·대상이 생략되거나 전환되는 핵심 관계·인과 절은 이름을 추가하거나 어순을 바꿔 재작성하지 말고 필요한 원문 절을 짧게 직접 인용한다. 인용에 붙이는 맥락도 원문에서 확인되는 내용만 쓰며, 지시관계를 확인하는 데 필요한 인접 맥락을 함께 보존한다.
허용·제안·요청·수용·거절은 누가 누구에게 무엇을 허용하거나 제안했는지, 누가 수용하거나 거절했는지를 각각 확인한다. 한쪽이 행동할 기회를 준 것을 반대쪽이 허락한 것으로 뒤집지 않는다.
Final mandatory boundary pass: scan every candidate clause containing 말했다/밝혔다/답했다/약속했다 or a permission, offer, acceptance or refusal predicate. Match the exact summarized proposition to a source entry with type "dialogue" from that actor and match the direction to its adjacent action context. A proposition supported only by type "action" must be written as narrated state, knowledge, thought or intention without a speech verb. If an exact dialogue match is absent, rewrite the clause rather than guessing a speaker. Perform this pass after every compression rewrite as well.
Do this grounding check silently; output only source facts, never the checklist or review commentary.
${factualPropositionInstructions}`;
export const countFactualCharacters = (text: string) => Array.from(text).length;
export const measureFactualRecap = (value: { entries: readonly { fact: string }[]; confirmedState: string | null }) => {
  const entries = value.entries.map((entry) => countFactualCharacters(entry.fact));
  const confirmedState = countFactualCharacters(value.confirmedState ?? '');
  return {
    policy: FACTUAL_LENGTH_POLICY as typeof FACTUAL_LENGTH_POLICY,
    unit: 'unicode_code_points' as const,
    entries,
    confirmedState,
    total: entries.reduce((sum, count) => sum + count, 0) + confirmedState,
  };
};
export const validateFactualLength = (value: Parameters<typeof measureFactualRecap>[0]) => {
  const measured = measureFactualRecap(value);
  if (value.entries.length < 1 || value.entries.length > 4)
    throw new Error(`${FACTUAL_LENGTH_POLICY}: expected 1-4 entries`);
  if (measured.total > 1200)
    throw new Error(`${FACTUAL_LENGTH_POLICY}: body is ${measured.total} code points; maximum is 1200`);
  return measured;
};
export const factualLengthInstructions = `Factual length policy ${FACTUAL_LENGTH_POLICY}: usually target 800-1000 Unicode code points; maximum 1200 for the entire four-turn recap.
Count each entries[*].fact and confirmedState exactly once, including all spaces and punctuation. Exclude JSON keys, metadata, flags, rendered bullets and labels. Count Unicode code points without normalization.
The target is not a minimum: never pad a sufficient short recap. Keep about 200 code points of headroom below the hard maximum when the source permits. Use 1-4 chronological, non-overlapping entries; adjacent events may be combined rather than forcing one entry per turn.
About 300 characters per entry is guidance, not a per-entry limit. Allocate the total budget according to event density.
Use compact Korean ledger clauses rather than retelling a scene in full prose. Remove decorative modifiers and redundant phrasing, not distinct material events, feelings or boundaries.
Use a short confirmedState only when useful; use null if it merely repeats entries. Include it in the total budget.
Preserve actual actors, important supporting-character events and explicit emotions, uncertainty, and the distinction between preparation and completion. Compress repeated wording, not important facts; never truncate text to fit.`;
