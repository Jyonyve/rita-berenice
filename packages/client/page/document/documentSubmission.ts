export type SubmissionKind = 'generate' | 'rewrite';
export const createSubmissionGuard = () => {
  let current: SubmissionKind | undefined;
  return {
    begin(kind: SubmissionKind) {
      if (current) return false;
      current = kind;
      return true;
    },
    end(kind: SubmissionKind) {
      if (current === kind) current = undefined;
    },
    get active() {
      return current;
    },
  };
};
export type DocumentRequestView = {
  active: boolean;
  userId?: string;
  sessionId: string;
  documentId?: string;
  generationKey?: string;
  selectionVersion?: number;
};
export const sameDocumentRequestView = (before: DocumentRequestView, current: DocumentRequestView) =>
  current.active &&
  before.userId === current.userId &&
  before.sessionId === current.sessionId &&
  before.documentId === current.documentId &&
  before.generationKey === current.generationKey &&
  before.selectionVersion === current.selectionVersion;

export const showsSubmissionProgress = (
  active: SubmissionKind | undefined,
  kind: SubmissionKind,
  requestDocument?: string,
  selectedDocument?: string,
) => active === kind && (kind === 'generate' || requestDocument === selectedDocument);
