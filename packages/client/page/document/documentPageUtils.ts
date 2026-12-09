import {
  DOCUMENT_RECORDED_METADATA_FIELDS,
  type DocumentDraftUpdate,
  type DocumentInfo,
  type DocumentRecordedMetadataField,
} from '@rita-berenice/shared/domain';

export type DocumentRagFilter = 'all' | 'included' | 'notIncluded' | 'archived';

export type AttachedPassage = { id: string; start: number; end: number; text: string };
export type AttachedPassageReplacement = { id: string; text: string };

/** Safely applies passage rewrites tied to the exact body sent with the request. */
export const applyAttachedPassages = (
  body: string,
  originalBody: string,
  passages: AttachedPassage[],
  replacements: AttachedPassageReplacement[],
): { body: string; conflict: boolean } => {
  const unchanged = body === originalBody;
  const ids = new Set<string>();
  const ranges: AttachedPassage[] = [];
  for (const passage of passages) {
    if (
      !passage.id ||
      ids.has(passage.id) ||
      passage.start < 0 ||
      passage.end <= passage.start ||
      passage.end > originalBody.length ||
      passage.end - passage.start !== passage.text.length ||
      originalBody.slice(passage.start, passage.end) !== passage.text
    )
      return { body, conflict: true };
    ids.add(passage.id);
    ranges.push(passage);
  }
  for (let index = 1; index < ranges.length; index++)
    if (ranges[index - 1]!.start >= ranges[index]!.start || ranges[index - 1]!.end > ranges[index]!.start)
      return { body, conflict: true };
  if (replacements.length !== passages.length) return { body, conflict: true };
  const replacementById = new Map<string, string>();
  for (const replacement of replacements) {
    if (!ids.has(replacement.id) || replacementById.has(replacement.id)) return { body, conflict: true };
    replacementById.set(replacement.id, replacement.text);
  }
  if (replacementById.size !== ids.size) return { body, conflict: true };
  if (unchanged) {
    let result = body;
    for (const passage of [...ranges].reverse())
      result = result.slice(0, passage.start) + replacementById.get(passage.id)! + result.slice(passage.end);
    return { body: result, conflict: false };
  }
  return { body, conflict: true };
};

export const createInstantRewriteProposal = (
  document: Pick<DocumentInfo, 'documentId' | 'body'>,
  selection: string,
  replacement: string,
) => ({
  documentId: document.documentId,
  originalBody: document.body,
  before: selection || document.body,
  after: replacement,
  ...(selection ? { selection } : {}),
});

export const mergeSelectedPassage = (
  latestBody: string,
  originalBody: string,
  originalSelection: string,
  replacement: string,
): { body: string; conflict: boolean } => {
  const originalIndex = originalBody.indexOf(originalSelection);
  if (!originalSelection || originalIndex < 0 || originalBody.indexOf(originalSelection, originalIndex + 1) >= 0)
    return { body: latestBody, conflict: true };
  const latestIndex = latestBody.indexOf(originalSelection);
  if (latestIndex < 0 || latestBody.indexOf(originalSelection, latestIndex + 1) >= 0)
    return { body: latestBody, conflict: true };

  const prefix = originalBody.slice(Math.max(0, originalIndex - 100), originalIndex);
  const suffix = originalBody.slice(
    originalIndex + originalSelection.length,
    originalIndex + originalSelection.length + 100,
  );
  const latestPrefix = latestBody.slice(Math.max(0, latestIndex - prefix.length), latestIndex);
  const latestSuffix = latestBody.slice(
    latestIndex + originalSelection.length,
    latestIndex + originalSelection.length + suffix.length,
  );
  const anchored =
    (prefix ? latestPrefix === prefix : latestIndex === 0) &&
    (suffix ? latestSuffix === suffix : latestIndex + originalSelection.length === latestBody.length);
  if (!anchored) return { body: latestBody, conflict: true };

  const end = latestIndex + originalSelection.length;
  return { body: `${latestBody.slice(0, latestIndex)}${replacement}${latestBody.slice(end)}`, conflict: false };
};

export const mergeRewriteProposal = (
  latestBody: string,
  proposal: { originalBody?: string; after: string },
  selection?: string,
): { body: string; conflict: boolean } => {
  if (!selection) return { body: proposal.after, conflict: false };
  if (proposal.originalBody == undefined) return { body: latestBody, conflict: true };
  return mergeSelectedPassage(latestBody, proposal.originalBody, selection, proposal.after);
};

export const filterDocumentsByRagPreference = (
  documents: DocumentInfo[],
  filter: DocumentRagFilter,
): DocumentInfo[] => {
  if (filter === 'all') return documents.filter((document) => document.status !== 'archived');
  if (filter === 'archived') return documents.filter((document) => document.status === 'archived');
  const included = filter === 'included';
  return documents.filter(
    (document) => document.status !== 'archived' && Boolean(document.retrievalEnabled) === included,
  );
};

export const resolveSelectedDocument = (
  documents: DocumentInfo[],
  filter: DocumentRagFilter,
  selectedId: string | undefined,
): DocumentInfo | undefined => {
  const visibleDocuments = filterDocumentsByRagPreference(documents, filter);
  return visibleDocuments.find((document) => document.documentId === selectedId) ?? visibleDocuments[0];
};

export type DocumentEditorSetter<T> = (next: T) => void;

export const applyDocumentResponseToEditor = <T>(
  requestedDocumentId: string,
  selectedDocumentId: string | undefined,
  response: T,
  responseRevision: number,
  setEditor: DocumentEditorSetter<T>,
  setRevision: (revision: number) => void,
): boolean => {
  if (requestedDocumentId !== selectedDocumentId) return false;
  setEditor(response);
  setRevision(responseRevision);
  return true;
};

export const rollbackRetrievalPreference = <T>(
  requestedDocumentId: string,
  selectedDocumentId: string | undefined,
  previous: T,
  setEditor: DocumentEditorSetter<T>,
): boolean => {
  if (requestedDocumentId !== selectedDocumentId) return false;
  setEditor(previous);
  return true;
};

export const saveDraftBeforeApproval = async <
  T extends {
    documentId: string;
    revision: number;
    status: string;
  },
>(input: {
  document: T;
  isDirty: boolean;
  expectedRevision: number | undefined;
  getSelectedDocumentId: () => string | undefined;
  save: (expectedRevision: number) => Promise<T>;
  approve: (document: T) => Promise<void>;
}): Promise<boolean> => {
  let approvalTarget = input.document;
  if (input.isDirty) {
    if (input.expectedRevision === undefined || input.expectedRevision !== input.document.revision) return false;
    approvalTarget = await input.save(input.expectedRevision);
  }
  if (
    input.getSelectedDocumentId() !== input.document.documentId ||
    approvalTarget.documentId !== input.document.documentId ||
    approvalTarget.status !== 'draft'
  ) {
    return false;
  }
  await input.approve(approvalTarget);
  return true;
};

// Unexposed metadata is omitted so saving text never clears existing values.
export const toDraftUpdate = (
  editor: Pick<DocumentInfo, 'title' | 'body' | 'retrievalEnabled'>,
  expectedRevision: number,
) => ({
  title: editor.title,
  body: editor.body,
  retrievalEnabled: editor.retrievalEnabled,
  expectedRevision,
});
export const toManualDraftCreate = (
  editor: Pick<DocumentInfo, 'title' | 'body'>,
  sessionId: string,
  clientRequestId: string,
) => ({
  title: editor.title,
  body: editor.body,
  sessionId,
  clientRequestId,
  claimMode: 'unknown' as const,
  issuer: '시스템',
  viewpoint: '시스템',
});

type ProposalMetadata = Pick<
  DocumentInfo,
  | 'documentKind'
  | 'issuer'
  | 'viewpoint'
  | 'claimMode'
  | 'eventKey'
  | 'timelineOrder'
  | 'inWorldTime'
  | 'recordedMetadataFields'
>;
export const proposalMetadataUpdate = (
  current: ProposalMetadata,
  proposal: Partial<ProposalMetadata>,
): Partial<DocumentDraftUpdate> => {
  const result: Partial<DocumentDraftUpdate> = {};
  if (!current.recordedMetadataFields || !proposal.recordedMetadataFields) return result;
  const recorded = current.recordedMetadataFields;
  const candidates = proposal.recordedMetadataFields;
  for (const key of ['documentKind', 'issuer', 'viewpoint', 'eventKey', 'inWorldTime'] as const) {
    if (!recorded.includes(key) && candidates.includes(key) && proposal[key] != undefined) result[key] = proposal[key];
  }
  if (!recorded.includes('claimMode') && candidates.includes('claimMode') && proposal.claimMode != undefined)
    result.claimMode = proposal.claimMode;
  if (
    !recorded.includes('timelineOrder') &&
    candidates.includes('timelineOrder') &&
    proposal.timelineOrder != undefined
  )
    result.timelineOrder = proposal.timelineOrder;
  return result;
};

export const resolveProposalApplication = (input: {
  selectedId?: string;
  proposalId: string;
  saveConflict?: boolean;
  revision: number;
  editorRevision?: number;
  expectedRevision?: number;
  applyAllowed?: boolean;
  allowInstantDrift?: boolean;
  currentBody: string;
  originalBody?: string;
  selection?: string;
  replacement: string;
  reselected?: string;
}): { body?: string; reason?: string } => {
  if (
    input.saveConflict ||
    input.selectedId !== input.proposalId ||
    input.editorRevision !== input.revision ||
    input.expectedRevision == undefined
  )
    return { reason: 'revision' };
  const drift = input.revision !== input.expectedRevision;
  if (input.applyAllowed === false && !(input.allowInstantDrift && drift && input.selection))
    return { reason: 'unavailable' };
  if (drift && !(input.allowInstantDrift && input.selection)) return { reason: 'revision' };
  if (!input.selection) {
    if (input.originalBody == undefined || input.originalBody !== input.currentBody) return { reason: 'conflict' };
    return { body: input.replacement };
  }
  if (input.reselected) {
    const index = input.currentBody.indexOf(input.reselected);
    if (index < 0 || input.currentBody.indexOf(input.reselected, index + 1) >= 0) return { reason: 'conflict' };
    return {
      body:
        input.currentBody.slice(0, index) +
        input.replacement +
        input.currentBody.slice(index + input.reselected.length),
    };
  }
  const merged = mergeRewriteProposal(
    input.currentBody,
    { originalBody: input.originalBody, after: input.replacement },
    input.selection,
  );
  return merged.conflict ? { reason: 'conflict' } : { body: merged.body };
};

export const getRecordedMetadataFields = (
  value: Pick<DocumentInfo, 'recordedMetadataFields'>,
): DocumentRecordedMetadataField[] =>
  DOCUMENT_RECORDED_METADATA_FIELDS.filter((key) => value.recordedMetadataFields?.includes(key));
export const recordedMetadataChanges = (
  document: DocumentInfo,
  editor: Pick<DocumentInfo, DocumentRecordedMetadataField>,
): Partial<DocumentDraftUpdate> => {
  const result: Partial<DocumentDraftUpdate> = {};
  for (const key of getRecordedMetadataFields(document)) {
    if (key === 'timelineOrder') {
      if (editor.timelineOrder !== document.timelineOrder) {
        if (editor.timelineOrder == undefined) result.clearTimelineOrder = true;
        else result.timelineOrder = editor.timelineOrder;
      }
    } else if (key === 'claimMode') {
      if (editor.claimMode !== document.claimMode) result.claimMode = editor.claimMode;
    } else if (editor[key] !== document[key]) result[key] = editor[key];
  }
  return result;
};

export const eligibleProposalMetadataSource = <T>(
  source: T | undefined,
  expectedRevision: number | undefined,
  revision: number,
): T | undefined => (expectedRevision != undefined && expectedRevision === revision ? source : undefined);
