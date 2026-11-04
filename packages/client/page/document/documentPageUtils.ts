import type { DocumentInfo } from '@rita-berenice/shared/domain';

export type DocumentRagFilter = 'all' | 'included' | 'notIncluded' | 'archived';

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
