import { useEffect, useMemo, useRef, useState } from 'react';
import { useOutletContext, useParams } from 'react-router';
import {
  Box,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  IconButton,
  Popover,
  Popper,
  List,
  ListItemButton,
  ListItemText,
  LinearProgress,
  MenuItem,
  Stack,
  Switch,
  Tab,
  Tabs,
  TextField,
  type SxProps,
  type Theme,
  Typography,
  Tooltip,
} from '@mui/material';
import ArchiveOutlinedIcon from '@mui/icons-material/ArchiveOutlined';
import HelpOutlineIcon from '@mui/icons-material/HelpOutline';
import CheckIcon from '@mui/icons-material/Check';
import FormatQuoteIcon from '@mui/icons-material/FormatQuote';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import AutoAwesomeOutlinedIcon from '@mui/icons-material/AutoAwesomeOutlined';
import DifferenceOutlinedIcon from '@mui/icons-material/DifferenceOutlined';
import { ApiError, DOCUMENT_CLAIM_MODES, type DocumentInfo } from '@rita-berenice/shared/domain';
import { DEFAULT_EMOTION, LANG_KEYS, SELECTABLE_MODEL_INFO } from '@rita-berenice/shared/config';
import { parseSessionId } from '@rita-berenice/shared/util';
import { useDateFormatter } from '../../hook/useDateFormatter.js';
import { useDocumentApi } from '../../hook/api/useDocumentApi.js';
import { useDocumentBatchApi } from '../../hook/api/useDocumentBatchApi.js';
import { useDocumentOperations } from '../../hook/api/useDocumentOperations.js';
import type { DocumentOperationInfo } from '@rita-berenice/shared/api';
import {
  mapInstantProposal,
  operationActions,
  operationRequiresConfirmation,
  readLegacyGeneration,
} from './documentOperationUtils.js';
import { fetchDocumentProposal } from '../../hook/api/useDocumentBatchApi.js';
import { useDocumentFailureHistory } from '../../hook/api/useDocumentFailureHistory.js';
import { useLlmApi } from '../../hook/api/useLlmApi.js';
import { useCharacterApi, useProfileApi, useSessionApi } from '../../hook/api/index.js';
import type { HeaderContextType } from '../../layout/RootLayout.js';
import { GlassButton, GlassCard, GlassPaper } from '../../layout/component/glass/index.js';
import { SafeRichText } from '../../layout/component/SafeRichText.js';
import { AiModelSelector } from '../chat/AiModelSelector.js';
import { formatLang, getLangText } from '../../util/translateUtils.js';
import { getClientErrorMessage } from '../../util/clientApiHelpers.js';
import { getImageForEmotion } from '../../util/portraitUtils.js';
import { getConversationAvatar } from '../chat/conversationAvatarUtils.js';
import { useToast } from '../../provider/ToastProvider.jsx';
import { useAuth } from '../../provider/AuthProvider.jsx';
import { DocumentDiff } from './DocumentDiff.js';
import { resolveLastDocumentRequest } from './documentDiffUtils.js';
import {
  applyAttachedPassages,
  filterDocumentsByRagPreference,
  applyDocumentResponseToEditor,
  resolveSelectedDocument,
  rollbackRetrievalPreference,
  saveDraftBeforeApproval,
  type DocumentRagFilter,
} from './documentPageUtils.js';
import {
  createInstantRewriteProposal,
  mergeRewriteProposal,
  toDraftUpdate,
  toManualDraftCreate,
  proposalMetadataUpdate,
  resolveProposalApplication,
  getRecordedMetadataFields,
  recordedMetadataChanges,
  eligibleProposalMetadataSource,
} from './documentPageUtils.js';
import { createSubmissionGuard, sameDocumentRequestView, showsSubmissionProgress } from './documentSubmission.js';
import { buildRewriteInput } from './documentRewriteRecovery.js';
import {
  availableStorage,
  readConfirmedDocuments,
  confirmDocument,
  selectVisibleDocumentBatches,
} from './documentCompletionRead.js';
import { getSelectionViewport, measureTextareaSelection } from './documentSelectionAnchor.js';

type EditorState = Pick<
  DocumentInfo,
  | 'title'
  | 'body'
  | 'documentKind'
  | 'issuer'
  | 'viewpoint'
  | 'claimMode'
  | 'eventKey'
  | 'inWorldTime'
  | 'retrievalEnabled'
> & { timelineOrder?: number };

const LOCAL_DRAFT_ID = 'unsaved:local';

type ComparisonState = { documentId: string; before: EditorState; instruction: string };

const toEditorState = (document: DocumentInfo): EditorState => ({
  title: document.title,
  body: document.body,
  documentKind: document.documentKind ?? '',
  issuer: document.issuer ?? '시스템',
  viewpoint: document.viewpoint ?? '시스템',
  claimMode: document.claimMode ?? 'unknown',
  eventKey: document.eventKey ?? '',
  ...(document.timelineOrder != undefined ? { timelineOrder: document.timelineOrder } : {}),
  inWorldTime: document.inWorldTime ?? '',
  retrievalEnabled: document.retrievalEnabled,
});

const isEditorDirty = (document: DocumentInfo, editor: EditorState): boolean => {
  const original = toEditorState(document);
  return (
    original.title !== editor.title ||
    original.body !== editor.body ||
    original.documentKind !== editor.documentKind ||
    original.issuer !== editor.issuer ||
    original.viewpoint !== editor.viewpoint ||
    original.claimMode !== editor.claimMode ||
    original.eventKey !== editor.eventKey ||
    original.timelineOrder !== editor.timelineOrder ||
    original.inWorldTime !== editor.inWorldTime ||
    original.retrievalEnabled !== editor.retrievalEnabled
  );
};

const editorToDiffText = (editor: EditorState): string =>
  [
    `${getLangText(LANG_KEYS.DOCUMENT_TITLE)}: ${editor.title}`,
    `${getLangText(LANG_KEYS.DOCUMENT_KIND)}: ${editor.documentKind}`,
    `${getLangText(LANG_KEYS.DOCUMENT_ISSUER)}: ${editor.issuer}`,
    `${getLangText(LANG_KEYS.DOCUMENT_VIEWPOINT)}: ${editor.viewpoint}`,
    `${getLangText(LANG_KEYS.DOCUMENT_CLAIM_MODE)}: ${getDocumentClaimModeText(editor.claimMode)}`,
    `${getLangText(LANG_KEYS.DOCUMENT_EVENT_KEY)}: ${editor.eventKey}`,
    `${getLangText(LANG_KEYS.DOCUMENT_TIMELINE_ORDER)}: ${editor.timelineOrder ?? ''}`,
    `${getLangText(LANG_KEYS.DOCUMENT_IN_WORLD_TIME)}: ${editor.inWorldTime}`,
    '',
    `${getLangText(LANG_KEYS.DOCUMENT_CONTENT)}:`,
    editor.body,
  ].join('\n');

const getDocumentStatusText = (status: DocumentInfo['status']) =>
  getLangText(
    {
      draft: LANG_KEYS.DOCUMENT_STATUS_DRAFT,
      approved: LANG_KEYS.DOCUMENT_STATUS_APPROVED,
      archived: LANG_KEYS.DOCUMENT_STATUS_ARCHIVED,
    }[status],
  );

const getDocumentClaimModeText = (claimMode: DocumentInfo['claimMode']) =>
  getLangText(
    {
      record: LANG_KEYS.DOCUMENT_CLAIM_RECORD,
      statement: LANG_KEYS.DOCUMENT_CLAIM_STATEMENT,
      report: LANG_KEYS.DOCUMENT_CLAIM_REPORT,
      rumor: LANG_KEYS.DOCUMENT_CLAIM_RUMOR,
      opinion: LANG_KEYS.DOCUMENT_CLAIM_OPINION,
      propaganda: LANG_KEYS.DOCUMENT_CLAIM_PROPAGANDA,
      unknown: LANG_KEYS.DOCUMENT_CLAIM_UNKNOWN,
    }[claimMode],
  );

export function DocumentPage() {
  const { userId } = useAuth();
  const { sessionId = '' } = useParams();
  return <SessionDocumentPage key={`${userId ?? ''}:${sessionId}`} sessionId={sessionId} />;
}

function RecoveredDocumentBody({ body }: { body: string }) {
  const [copyStatus, setCopyStatus] = useState<'pending' | 'success' | 'error'>();
  const copying = useRef(false);

  const copyBody = async () => {
    if (copying.current) return;
    copying.current = true;
    setCopyStatus('pending');
    try {
      await navigator.clipboard.writeText(body);
      setCopyStatus('success');
    } catch {
      setCopyStatus('error');
    } finally {
      copying.current = false;
    }
  };

  return (
    <>
      <TextField
        label={getLangText(LANG_KEYS.DOCUMENT_CONTENT)}
        value={body}
        multiline
        minRows={8}
        fullWidth
        slotProps={{ input: { readOnly: true } }}
      />
      <GlassButton onClick={() => void copyBody()} disabled={copyStatus === 'pending'}>
        {getLangText(copyStatus === 'pending' ? LANG_KEYS.DOCUMENT_COPYING : LANG_KEYS.DOCUMENT_FAILURE_COPY)}
      </GlassButton>
      {(copyStatus === 'success' || copyStatus === 'error') && (
        <Typography
          role={copyStatus === 'error' ? 'alert' : 'status'}
          color={copyStatus === 'error' ? 'error' : 'text.secondary'}
        >
          {getLangText(
            copyStatus === 'error' ? LANG_KEYS.DOCUMENT_FAILURE_COPY_ERROR : LANG_KEYS.DOCUMENT_FAILURE_COPIED,
          )}
        </Typography>
      )}
    </>
  );
}

function SessionDocumentPage({ sessionId }: { sessionId: string }) {
  const { currentLocale } = useDateFormatter();
  const { setHeaderInfo } = useOutletContext<HeaderContextType>();
  const api = useDocumentApi();
  const { addToast } = useToast();
  const requestIds = useRef(new Map<string, string>());
  const requestIdFor = (signature: string) => {
    const known = requestIds.current.get(signature);
    if (known) return known;
    const next = crypto.randomUUID();
    requestIds.current.set(signature, next);
    return next;
  };
  const { userId } = useAuth();
  const [confirmedDocuments, setConfirmedDocuments] = useState<string[]>([]);
  useEffect(() => {
    setConfirmedDocuments(userId ? readConfirmedDocuments(availableStorage(), userId) : []);
  }, [userId]);
  const confirmCompletedDocument = (documentId: string) => {
    if (!userId) return;
    setConfirmedDocuments(confirmDocument(availableStorage(), userId, documentId));
  };
  const [isFailureHistoryOpen, setFailureHistoryOpen] = useState(false);
  const failureHistory = useDocumentFailureHistory(userId ?? '', sessionId, isFailureHistoryOpen);
  const { getModelCatalog } = useLlmApi();
  const { data: modelCatalog } = getModelCatalog();
  const { data, isLoading, isFetching, error, refetch } = api.getDocumentsBySession(sessionId);
  const { data: batches } = useDocumentBatchApi(userId ?? '', false, sessionId);
  const operations = useDocumentOperations(userId ?? '', sessionId);
  const characterId = useMemo(() => parseSessionId(sessionId)?.characterId ?? '', [sessionId]);
  const { data: characterRes } = useCharacterApi().getCharacter(characterId);
  const { data: profileRes } = useProfileApi().getProfileBySessionId(sessionId);
  const legacyGeneration = useMemo(
    () => readLegacyGeneration(availableStorage(), profileRes?.profileInfo?.profileId, sessionId),
    [profileRes?.profileInfo?.profileId, sessionId],
  );
  const { data: sessionRes } = useSessionApi().getSession(sessionId);
  const [localDraft, setLocalDraft] = useState<EditorState>();
  const localCreateRequest = useRef<{ id: string; attempted: boolean } | undefined>(undefined);
  const hasLocalDraft = !!localDraft;
  const localDocument = useMemo<DocumentInfo | undefined>(
    () =>
      hasLocalDraft
        ? {
            documentId: LOCAL_DRAFT_ID,
            sessionId,
            characterId,
            userId: userId ?? '',
            title: '',
            body: '',
            origin: 'manual',
            status: 'draft',
            retrievalEnabled: false,
            groundingMode: 'invented',
            claimMode: 'unknown',
            revision: 0,
            createdAt: '',
            updatedAt: '',
            sourceRefs: { chatTurnIds: [], loreIds: [], historyIds: [], recapIds: [], documentIds: [] },
          }
        : undefined,
    [hasLocalDraft, sessionId, characterId, userId],
  );
  const documents = useMemo(
    () => (localDocument ? [localDocument, ...(data?.documentInfos ?? [])] : (data?.documentInfos ?? [])),
    [data, localDocument],
  );
  const allSessionBatches = (batches?.documentBatchInfos ?? []).filter((batch) => batch.sessionId === sessionId);
  const documentBatches = selectVisibleDocumentBatches(allSessionBatches, sessionId, confirmedDocuments);
  const refreshedCompletedBatches = useRef(new Set<string>());
  useEffect(() => {
    const completed = (batches?.documentBatchInfos ?? []).filter(
      (batch) =>
        batch.sessionId === sessionId &&
        batch.operation === 'generate' &&
        batch.status === 'completed' &&
        batch.resultDocumentId,
    );
    if (completed.some((batch) => !refreshedCompletedBatches.current.has(batch.batchId))) {
      for (const batch of completed) refreshedCompletedBatches.current.add(batch.batchId);
      void refetch();
    }
  }, [batches?.documentBatchInfos, refetch, sessionId]);
  const loadError = error && getClientErrorMessage(error, getLangText(LANG_KEYS.ERROR_OCCURRED));
  type DocumentAction =
    | 'generate'
    | 'rewrite'
    | 'save'
    | 'approve'
    | 'delete'
    | 'archive'
    | 'retrieval'
    | `retry:${string}`
    | `reconcile:${string}`
    | `proposal:${string}`
    | `result:${string}`
    | `operation:${string}`;
  const activeAction = useRef<DocumentAction | undefined>(undefined);
  const [pendingAction, setPendingAction] = useState<DocumentAction>();
  const isMutating = pendingAction !== undefined;
  const [submissionGuard] = useState(createSubmissionGuard);
  const [pendingSubmission, setPendingSubmission] = useState<'generate' | 'rewrite'>();
  const [submissionDocumentId, setSubmissionDocumentId] = useState<string>();
  const runDocumentAction = async (action: DocumentAction, run: () => Promise<unknown>) => {
    const submission = action === 'generate' || action === 'rewrite';
    if (submission) {
      if (!submissionGuard.begin(action)) return;
      setSubmissionDocumentId(selectedIdRef.current);
      setPendingSubmission(action);
    } else {
      if (activeAction.current) return;
      activeAction.current = action;
      setPendingAction(action);
    }
    try {
      await run();
    } catch (error) {
      if (action === 'save') {
        addToast(
          getLangText(
            error instanceof ApiError && error.status === 409
              ? LANG_KEYS.DOCUMENT_SAVE_CONFLICT
              : LANG_KEYS.DOCUMENT_SAVE_FAILED,
          ),
          'error',
        );
      } else if (action === 'delete') {
        addToast(getLangText(LANG_KEYS.DOCUMENT_DELETE_FAILED), 'error');
      } else if (action === 'generate') {
        addToast(getClientErrorMessage(error, getLangText(LANG_KEYS.ERROR_OCCURRED)), 'error', 7000);
      }
      // Other request errors are reported by the API client or generation mutation.
    } finally {
      if (submission) {
        submissionGuard.end(action);
        if (rewriteView.current.active) setPendingSubmission(undefined);
      } else {
        activeAction.current = undefined;
        if (rewriteView.current.active) setPendingAction(undefined);
      }
    }
  };
  const [ragFilter, setRagFilter] = useState<DocumentRagFilter>('all');
  const filteredDocuments = useMemo(() => filterDocumentsByRagPreference(documents, ragFilter), [documents, ragFilter]);
  const [selectedId, setSelectedId] = useState<string>();
  const selectedIdRef = useRef<string | undefined>(undefined);
  const selectionVersion = useRef(0);
  const recordSelectedId = (id: string | undefined) => {
    if (selectedIdRef.current !== id) selectionVersion.current += 1;
    selectedIdRef.current = id;
  };
  const selected = useMemo(
    () => resolveSelectedDocument(documents, ragFilter, selectedId),
    [documents, ragFilter, selectedId],
  );
  const handleRagFilterChange = (value: DocumentRagFilter) => {
    const nextSelection = resolveSelectedDocument(documents, value, selectedId);
    recordSelectedId(nextSelection?.documentId);
    setRagFilter(value);
    if (nextSelection?.documentId !== selected?.documentId) {
      openSavedEditor(nextSelection);
      setComparison(undefined);
      setIsComparisonVisible(true);
      setRewriteInstruction('');
    }
  };
  const [savedEditor, setSavedEditor] = useState<EditorState>();
  const lastServerDocument = useRef<DocumentInfo | undefined>(undefined);
  const recoveredEdits = useRef(new Map<string, EditorState>());
  const openSavedEditor = (document?: DocumentInfo) => {
    const recovered = document && recoveredEdits.current.get(document.documentId);
    setSavedEditor(recovered ?? (document ? toEditorState(document) : undefined));
    setEditorRevision(recovered ? 1 : document?.revision);
  };
  const isLocalDraft = selected?.documentId === LOCAL_DRAFT_ID;
  const editor = isLocalDraft ? localDraft : savedEditor;
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const setEditor = isLocalDraft ? setLocalDraft : setSavedEditor;
  const [editorRevision, setEditorRevision] = useState<number>();
  const hasRevisionConflict = Boolean(
    !isLocalDraft && selected?.status === 'draft' && editorRevision && editorRevision !== selected.revision,
  );
  const [comparison, setComparison] = useState<ComparisonState>();
  const [isComparisonVisible, setIsComparisonVisible] = useState(true);
  const [isRecoveryDialogOpen, setRecoveryDialogOpen] = useState(false);
  const recoveryRequest = useRef<AbortController | undefined>(undefined);
  const acknowledging = useRef(false);
  const closeRecovery = () => {
    recoveryRequest.current?.abort();
    recoveryRequest.current = undefined;
    setRecoveryDialogOpen(false);
    failureHistory.recover.reset();
  };
  useEffect(() => () => recoveryRequest.current?.abort(), []);
  const recovered = failureHistory.recover.data;
  const generationOwnerId = userId;
  const generationRecoveryKey = `${userId ?? ''}:${sessionId}`;
  const generationKeyRef = useRef(generationRecoveryKey);
  generationKeyRef.current = generationRecoveryKey;
  const [generationRequest, setGenerationRequest] = useState('');
  const [generationMode, setGenerationMode] = useState<'instant' | 'batch'>('instant');
  const [generationHelpAnchor, setGenerationHelpAnchor] = useState<HTMLElement>();
  const metadataLabels: Record<string, string> = {
    documentKind: getLangText(LANG_KEYS.DOCUMENT_KIND),
    issuer: getLangText(LANG_KEYS.DOCUMENT_ISSUER),
    viewpoint: getLangText(LANG_KEYS.DOCUMENT_VIEWPOINT),
    claimMode: getLangText(LANG_KEYS.DOCUMENT_CLAIM_MODE),
    eventKey: getLangText(LANG_KEYS.DOCUMENT_EVENT_KEY),
    timelineOrder: getLangText(LANG_KEYS.DOCUMENT_TIMELINE_ORDER),
    inWorldTime: getLangText(LANG_KEYS.DOCUMENT_IN_WORLD_TIME),
  };
  const quickAnswerLabel = getLangText(LANG_KEYS.DOCUMENT_QUICK_ANSWER);
  const longAnswerLabel = getLangText(LANG_KEYS.DOCUMENT_LONG_ANSWER);
  const generationHelpLabel = getLangText(LANG_KEYS.DOCUMENT_ANSWER_MODE_HELP);
  const [rewriteInstruction, setRewriteInstruction] = useState('');
  const [rewriteMode, setRewriteMode] = useState<'instant' | 'batch'>('instant');
  const [rewritePurpose, setRewritePurpose] = useState<'evidence' | 'style'>('evidence');
  const [passages, setPassages] = useState<
    Array<{ id: string; start: number; end: number; text: string; instruction: string }>
  >([]);
  const [passageSource, setPassageSource] = useState<{
    documentId: string;
    editorRevision: number;
    originalBody: string;
  }>();
  const stalePassages =
    passages.length > 0 &&
    (!passageSource ||
      passageSource.documentId !== selected?.documentId ||
      passageSource.editorRevision !== editorRevision ||
      passageSource.originalBody !== editor?.body ||
      passages.some((passage) => editor?.body.slice(passage.start, passage.end) !== passage.text));
  const [bodyRange, setBodyRange] = useState({ start: 0, end: 0 });
  const bodyInputRef = useRef<HTMLTextAreaElement>(null);
  const dismissedRangeRef = useRef<{ start: number; end: number } | undefined>(undefined);
  const passageButtonRef = useRef<HTMLButtonElement>(null);
  const passageFallbackRef = useRef<HTMLButtonElement>(null);
  const pendingPassageRef = useRef<{ start: number; end: number } | undefined>(undefined);
  const observedRangeRef = useRef<{ start: number; end: number } | undefined>(undefined);
  const coarseTouch = window.matchMedia('(pointer: coarse)').matches;
  const [passageAnchor, setPassageAnchor] = useState<DOMRect>();
  const [, setViewportRevision] = useState(0);
  const [passageNotice, setPassageNotice] = useState('');
  const syncSelection = (target: HTMLTextAreaElement, remeasure = false) => {
    if (pendingPassageRef.current) return;
    const range = { start: target.selectionStart, end: target.selectionEnd };
    const dismissed = dismissedRangeRef.current;
    if (dismissed && range.start === dismissed.start && range.end === dismissed.end) return;
    const previous = observedRangeRef.current;
    const changed = !previous || range.start !== previous.start || range.end !== previous.end;
    if (!changed && !remeasure) return;
    observedRangeRef.current = range;
    dismissedRangeRef.current = undefined;
    if (changed) setBodyRange(range);
    setPassageAnchor(measureTextareaSelection(target));
  };
  useEffect(() => {
    if (bodyRange.end <= bodyRange.start) return;
    let frame: number | undefined;
    const updateAnchor = () => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        setViewportRevision((revision) => revision + 1);
        const target = bodyInputRef.current;
        if (target && document.activeElement === target && !pendingPassageRef.current) {
          syncSelection(target, true);
        }
      });
    };
    window.addEventListener('scroll', updateAnchor, true);
    window.addEventListener('resize', updateAnchor);
    window.visualViewport?.addEventListener('scroll', updateAnchor);
    window.visualViewport?.addEventListener('resize', updateAnchor);
    return () => {
      window.removeEventListener('scroll', updateAnchor, true);
      window.removeEventListener('resize', updateAnchor);
      window.visualViewport?.removeEventListener('scroll', updateAnchor);
      window.visualViewport?.removeEventListener('resize', updateAnchor);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [bodyRange.start, bodyRange.end]);
  useEffect(() => {
    const updateSelection = () => {
      const target = bodyInputRef.current;
      if (!target || document.activeElement !== target || pendingPassageRef.current) return;
      syncSelection(target);
    };
    const target = bodyInputRef.current;
    target?.addEventListener('selectionchange', updateSelection);
    document.addEventListener('selectionchange', updateSelection);
    return () => {
      target?.removeEventListener('selectionchange', updateSelection);
      document.removeEventListener('selectionchange', updateSelection);
    };
  }, [selected?.documentId, isLocalDraft]);
  useEffect(() => {
    const release = (event: PointerEvent) => {
      const path = event.composedPath();
      if (
        event.type === 'pointerup' &&
        ((passageButtonRef.current && path.includes(passageButtonRef.current)) ||
          (passageFallbackRef.current && path.includes(passageFallbackRef.current)))
      )
        return;
      pendingPassageRef.current = undefined;
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, []);
  useEffect(() => {
    dismissedRangeRef.current = undefined;
    pendingPassageRef.current = undefined;
    observedRangeRef.current = undefined;
    setPassages([]);
    setPassageSource(undefined);
    setBodyRange({ start: 0, end: 0 });
    setPassageAnchor(undefined);
    setPassageNotice('');
  }, [selectedId]);
  const [proposalReselection, setProposalReselection] = useState('');
  const [rewriteProposal, setRewriteProposal] = useState<{
    documentId: string;
    requestId?: string;
    batchView?: { userId?: string; sessionId: string };
    metadataSource?: { kind: 'instant'; clientRequestId: string } | { kind: 'batch'; batchId: string; itemId: string };
    metadata?: Partial<import('@rita-berenice/shared/api').DocumentRewriteProposalInfo['proposal']>;
    before: string;
    after: string;
    selection?: string;
    passages?: import('./documentPageUtils.js').AttachedPassage[];
    replacements?: import('./documentPageUtils.js').AttachedPassageReplacement[];
    applyAllowed?: boolean;
    expectedRevision?: number;
    currentRevision?: number;
    originalBody?: string;
    conflict?: boolean;
    saveConflict?: boolean;
    mergedBody?: string;
    latestUserBody?: string;
  }>();
  const selectedDocumentId = selected?.documentId;
  const rewriteView = useRef<{ userId?: string; sessionId: string; documentId?: string; active: boolean }>({
    sessionId,
    active: true,
  });
  rewriteView.current = { userId, sessionId, documentId: selectedDocumentId, active: rewriteView.current.active };
  useEffect(() => {
    rewriteView.current.active = true;
    return () => {
      rewriteView.current.active = false;
    };
  }, []);
  useEffect(() => {
    setRewriteProposal((current) => (current?.documentId === selectedDocumentId ? current : undefined));
    setProposalReselection('');
  }, [userId, sessionId, selectedDocumentId]);

  const defaultDocumentModel = SELECTABLE_MODEL_INFO.openrouter.google[0];
  const [generationModelName, setGenerationModelName] = useState(defaultDocumentModel);

  useEffect(() => {
    if (!characterRes?.characterInfo || !profileRes?.profileInfo || !sessionRes?.sessionInfo) return;

    const character = characterRes.characterInfo;
    setHeaderInfo({
      characterId: character.characterId,
      profileShowName: profileRes.profileInfo.showName,
      sessionId,
      sessionTitle: sessionRes.sessionInfo.title,
      avatarUrl: getConversationAvatar(
        characterRes.characterAvatars[character.characterId],
        characterRes.characterPortraits[character.characterId],
        DEFAULT_EMOTION,
      ),
      profileAvatarUrl: profileRes.profileAvatars[profileRes.profileInfo.profileId],
      mobileImageUrl: getImageForEmotion(characterRes.characterPortraits[character.characterId], DEFAULT_EMOTION) ?? '',
    });
  }, [characterRes, profileRes, sessionId, sessionRes, setHeaderInfo]);

  // Clear in the same passive phase used to register headers in ChatPageLoader and
  // TermManagerPageLoader. On route replacement, the outgoing cleanup runs before setup.
  useEffect(() => {
    return () => setHeaderInfo(undefined);
  }, [setHeaderInfo]);

  useEffect(() => {
    if (!modelCatalog?.models.length) return;
    const fallbackModel =
      modelCatalog.models.find(({ platform, provider }) => platform === 'openrouter' && provider === 'google')?.id ??
      modelCatalog.models[0].id;
    if (!modelCatalog.models.some((model) => model.id === generationModelName)) {
      setGenerationModelName(fallbackModel);
    }
  }, [generationModelName, modelCatalog]);

  useEffect(() => {
    recordSelectedId(selected?.documentId);
    const previous = lastServerDocument.current;
    lastServerDocument.current = isLocalDraft ? undefined : selected;
    if (isLocalDraft) return;
    if (selected) {
      setSelectedId(selected.documentId);
      if (previous?.documentId === selected.documentId && previous.revision === selected.revision) return;
      if (
        previous?.documentId === selected.documentId &&
        selected.status === 'draft' &&
        savedEditor &&
        editorRevision !== selected.revision &&
        isEditorDirty(previous, savedEditor)
      )
        return;
      openSavedEditor(selected);
    } else {
      setSelectedId(undefined);
      setSavedEditor(undefined);
      setEditorRevision(undefined);
    }
  }, [selected?.documentId, selected?.revision, isLocalDraft]);

  const openLocalDraft = () => {
    if (activeAction.current) return;
    localCreateRequest.current ??= { id: crypto.randomUUID(), attempted: false };
    setLocalDraft(
      (current) =>
        current ?? {
          title: '',
          body: '',
          documentKind: '',
          issuer: '시스템',
          viewpoint: '시스템',
          claimMode: 'unknown',
          eventKey: '',
          inWorldTime: '',
          retrievalEnabled: false,
        },
    );
    setRagFilter('all');
    recordSelectedId(LOCAL_DRAFT_ID);
    setSelectedId(LOCAL_DRAFT_ID);
    setComparison(undefined);
    setIsComparisonVisible(true);
    setRewriteInstruction('');
  };

  const generateDraft = async () => {
    if (!userId || !generationRequest.trim()) return;
    const view = {
      ...rewriteView.current,
      documentId: selectedIdRef.current,
      selectionVersion: selectionVersion.current,
    };
    const originalEditor = editorRef.current;
    const text = generationRequest.trim();
    const signature = JSON.stringify(['generate', sessionId, text, generationModelName, generationMode]);
    const result = await api.generateDraft({
      sessionId,
      requestText: text,
      modelName: generationModelName,
      retrievalEnabled: false,
      mode: generationMode,
      clientRequestId: requestIdFor(signature),
    });
    await Promise.all([operations.refetch(), refetch()]);
    if (
      !sameDocumentRequestView(view, {
        ...rewriteView.current,
        documentId: selectedIdRef.current,
        selectionVersion: selectionVersion.current,
      }) ||
      editorRef.current !== originalEditor
    )
      return;
    requestIds.current.delete(signature);
    setGenerationRequest('');
    if ('documentInfo' in result) {
      if (selected && editor && isEditorDirty(selected, editor)) return;
      recordSelectedId(result.documentInfo.documentId);
      setSelectedId(result.documentInfo.documentId);
      openSavedEditor(result.documentInfo);
    }
  };

  const openOperation = async (operation: DocumentOperationInfo) => {
    if (!operation.documentId) return;
    const targetId = operation.documentId;
    if (
      selected &&
      selected.documentId !== targetId &&
      editor &&
      isEditorDirty(selected, editor) &&
      !window.confirm(getLangText(LANG_KEYS.DOCUMENT_OPERATION_DISCARD_EDIT))
    )
      return;
    const view = {
      ...rewriteView.current,
      documentId: selectedIdRef.current,
      selectionVersion: selectionVersion.current,
    };
    const originalEditor = editorRef.current;
    const target = await api.fetchDocument(targetId);
    const reply =
      operation.operation === 'rewrite'
        ? await api.fetchRewriteProposal(targetId, operation.clientRequestId)
        : undefined;
    if (
      !sameDocumentRequestView(view, {
        ...rewriteView.current,
        documentId: selectedIdRef.current,
        selectionVersion: selectionVersion.current,
      }) ||
      originalEditor !== editorRef.current ||
      target.sessionId !== sessionId ||
      target.userId !== userId
    )
      return;
    if (reply && (reply.documentRewriteStatus !== 'proposal_ready' || reply.targetDocumentId !== targetId)) {
      addToast(getLangText(LANG_KEYS.DOCUMENT_OPERATION_NOT_READY), 'warning');
      return;
    }
    await refetch();
    if (
      !sameDocumentRequestView(view, {
        ...rewriteView.current,
        documentId: selectedIdRef.current,
        selectionVersion: selectionVersion.current,
      }) ||
      originalEditor !== editorRef.current
    )
      return;
    if (selectedIdRef.current !== targetId) {
      recordSelectedId(targetId);
      setRagFilter('all');
      setSelectedId(targetId);
      openSavedEditor(target);
    }
    if (reply?.documentRewriteStatus === 'proposal_ready') {
      setRewriteProposal(mapInstantProposal(reply));
    }
  };

  const runOperation = async (operation: DocumentOperationInfo, regenerate: boolean) => {
    const legacy = legacyGeneration;
    const useLegacy =
      !operation.replayable &&
      operation.operation === 'generate' &&
      legacy?.clientRequestId === operation.clientRequestId;
    if (
      operationRequiresConfirmation(operation, regenerate) &&
      !window.confirm(getLangText(LANG_KEYS.DOCUMENT_OPERATION_CHARGE_CONFIRM))
    )
      return;
    try {
      if (useLegacy && legacy) {
        await api.generateDraft({
          sessionId,
          requestText: legacy.requestText,
          modelName: legacy.modelName,
          retrievalEnabled: false,
          mode: 'instant',
          clientRequestId: regenerate ? crypto.randomUUID() : legacy.clientRequestId,
          ...(regenerate ? { previousRequestId: operation.clientRequestId } : {}),
          ...(!regenerate && legacy.previousRequestId ? { previousRequestId: legacy.previousRequestId } : {}),
        });
      } else {
        await operations.action.mutateAsync({ requestId: operation.clientRequestId, regenerate });
      }
      await Promise.all([operations.refetch(), refetch()]);
    } catch (error) {
      addToast(getClientErrorMessage(error, getLangText(LANG_KEYS.DOCUMENT_OPERATION_FAILED)), 'error');
    }
  };

  const saveDraft = async () => {
    if (!selected || !editor || !editor.title.trim()) return;
    if (isLocalDraft) {
      const request = localCreateRequest.current;
      if (!request) return;
      const retrying = request.attempted;
      request.attempted = true;
      const { documentInfo } = await api.createManualDraft(toManualDraftCreate(editor, sessionId, request.id));
      const keepEdits = retrying && isEditorDirty(documentInfo, editor);
      localCreateRequest.current = undefined;
      setLocalDraft(undefined);
      if (keepEdits) recoveredEdits.current.set(documentInfo.documentId, editor);
      if (selectedIdRef.current === LOCAL_DRAFT_ID) {
        recordSelectedId(documentInfo.documentId);
        lastServerDocument.current = documentInfo;
        setSelectedId(documentInfo.documentId);
        setSavedEditor(keepEdits ? editor : toEditorState(documentInfo));
        setEditorRevision(keepEdits ? 1 : documentInfo.revision);
      }
      addToast(
        getLangText(keepEdits ? LANG_KEYS.DOCUMENT_CREATE_RETRY_RECOVERED : LANG_KEYS.DOCUMENT_SAVE_SUCCESS),
        'success',
      );
      return;
    }

    if (!editorRevision) return;
    if (hasRevisionConflict && !window.confirm(getLangText(LANG_KEYS.DOCUMENT_CONFIRM_SAVE_OVER_NEW_REVISION))) return;
    const requestDocumentId = selected.documentId;
    let result;
    try {
      result = await api.updateDraft({
        documentId: requestDocumentId,
        sessionId,
        input: {
          ...toDraftUpdate(editor, hasRevisionConflict ? selected.revision : editorRevision),
          ...recordedMetadataChanges(selected, editor),
        },
        reportErrorInEditor: true,
      });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      const latest = await api.fetchDocument(requestDocumentId);
      const latestEditor = toEditorState(latest);
      setSelectedId(latest.documentId);
      setSavedEditor(latestEditor);
      setEditorRevision(latest.revision);
      setEditor(editor);
      if (rewriteProposal?.documentId === requestDocumentId) {
        const merged = rewriteProposal.selection
          ? mergeRewriteProposal(latest.body, rewriteProposal, rewriteProposal.selection)
          : { body: latest.body, conflict: true };
        setRewriteProposal({
          ...rewriteProposal,
          before: latest.body,
          expectedRevision: latest.revision,
          conflict: merged.conflict,
          latestUserBody: latest.body,
          ...(merged.conflict ? {} : { mergedBody: merged.body }),
        });
      }
      addToast(getLangText(LANG_KEYS.DOCUMENT_SAVE_CONFLICT_COMPARE), 'warning');
      return;
    }
    recoveredEdits.current.delete(requestDocumentId);
    applyDocumentResponseToEditor(
      requestDocumentId,
      selectedIdRef.current,
      toEditorState(result.documentInfo),
      result.documentInfo.revision,
      setSavedEditor,
      setEditorRevision,
    );
    addToast(getLangText(LANG_KEYS.DOCUMENT_SAVE_SUCCESS), 'success');
  };

  const resolveCurrentProposal = (reselected?: string) => {
    if (!selected || !editor || !rewriteProposal) return { reason: 'unavailable' };
    if (rewriteProposal.replacements && !rewriteProposal.passages?.length)
      return { reason: 'conflict', body: undefined };
    if (rewriteProposal.passages?.length) {
      if (
        selected.documentId !== rewriteProposal.documentId ||
        selectedIdRef.current !== selected.documentId ||
        rewriteProposal.saveConflict ||
        rewriteProposal.applyAllowed === false ||
        selected.revision !== rewriteProposal.expectedRevision ||
        editorRevision !== selected.revision ||
        rewriteProposal.originalBody == undefined
      )
        return { reason: 'revision', body: undefined };
      const result = applyAttachedPassages(
        editor.body,
        rewriteProposal.originalBody,
        rewriteProposal.passages,
        rewriteProposal.replacements ?? [],
      );
      return result.conflict ? { reason: 'conflict', body: undefined } : { body: result.body, reason: undefined };
    }
    return resolveProposalApplication({
      selectedId: selected.documentId,
      proposalId: rewriteProposal.documentId,
      saveConflict: rewriteProposal.saveConflict,
      revision: selected.revision,
      editorRevision,
      expectedRevision: rewriteProposal.expectedRevision,
      applyAllowed: rewriteProposal.applyAllowed,
      allowInstantDrift: !!rewriteProposal.requestId && selected.status === 'draft',
      currentBody: editor.body,
      originalBody: rewriteProposal.originalBody,
      selection: rewriteProposal.selection,
      replacement: rewriteProposal.after,
      reselected,
    });
  };
  const applyRewriteProposal = async (reselected?: string) => {
    if (
      !selected ||
      !editor ||
      !rewriteProposal ||
      rewriteProposal.documentId !== selected.documentId ||
      selectedIdRef.current !== selected.documentId
    )
      return;
    const requestView = {
      ...rewriteView.current,
      documentId: selectedIdRef.current,
      selectionVersion: selectionVersion.current,
    };
    const stillViewing = () =>
      sameDocumentRequestView(requestView, {
        ...rewriteView.current,
        documentId: selectedIdRef.current,
        selectionVersion: selectionVersion.current,
      });
    const resolved = resolveCurrentProposal(reselected);
    if (resolved.body == undefined) {
      setRewriteProposal({ ...rewriteProposal, conflict: true, latestUserBody: editor.body });
      return;
    }
    const body = resolved.body;
    const metadataSource = eligibleProposalMetadataSource(
      rewriteProposal.metadataSource,
      rewriteProposal.expectedRevision,
      selected.revision,
    );
    const proposalEditor = { ...editor, body };
    try {
      const saved = await api.updateDraft({
        documentId: selected.documentId,
        sessionId,
        input: {
          ...toDraftUpdate(proposalEditor, selected.revision),
          ...(metadataSource ? proposalMetadataUpdate(selected, rewriteProposal.metadata ?? {}) : {}),
          ...(metadataSource ? { metadataSource } : {}),
          ...recordedMetadataChanges(selected, editor),
        },
        reportErrorInEditor: true,
      });
      if (!stillViewing()) return;
      setEditor(toEditorState(saved.documentInfo));
      setSavedEditor(toEditorState(saved.documentInfo));
      setEditorRevision(saved.documentInfo.revision);
      setRewriteProposal(undefined);
      setPassages([]);
      setPassageSource(undefined);
      setProposalReselection('');
      addToast(getLangText(LANG_KEYS.DOCUMENT_SAVE_SUCCESS), 'success');
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      const latest = await api.fetchDocument(selected.documentId);
      if (!stillViewing()) return;
      setRewriteProposal({
        ...rewriteProposal,
        latestUserBody: latest.body,
        conflict: true,
        saveConflict: true,
      });
      addToast(getLangText(LANG_KEYS.DOCUMENT_SAVE_CONFLICT_RESELECT), 'warning');
    }
  };

  const rewriteDraft = async () => {
    const requestView = {
      ...rewriteView.current,
      documentId: selectedIdRef.current,
      generationKey: generationRecoveryKey,
      selectionVersion: selectionVersion.current,
    };
    const stillViewingRequest = () =>
      sameDocumentRequestView(requestView, {
        ...rewriteView.current,
        documentId: selectedIdRef.current,
        generationKey: generationKeyRef.current,
        selectionVersion: selectionVersion.current,
      });
    if (
      isLocalDraft ||
      hasRevisionConflict ||
      !selected ||
      !editor ||
      !editorRevision ||
      selected.status !== 'draft' ||
      (!rewriteInstruction.trim() && !passages.some((passage) => passage.instruction.trim())) ||
      stalePassages
    )
      return;
    const baseDocument = isEditorDirty(selected, editor)
      ? (
          await api.updateDraft({
            documentId: selected.documentId,
            sessionId,
            input: { ...toDraftUpdate(editor, editorRevision), ...recordedMetadataChanges(selected, editor) },
          })
        ).documentInfo
      : selected;
    if (!stillViewingRequest()) return;
    const instruction = rewriteInstruction.trim();
    const selection = '';
    const signature = JSON.stringify([
      'rewrite',
      baseDocument.documentId,
      baseDocument.revision,
      instruction,
      generationModelName,
      rewriteMode,
      rewritePurpose,
      selection,
      passages,
    ]);
    const input = buildRewriteInput(
      instruction,
      generationModelName,
      baseDocument.revision,
      requestIdFor(signature),
      rewriteMode,
      selection,
      rewritePurpose,
    );
    if (passages.length)
      input.passages = [...passages]
        .sort((a, b) => a.start - b.start)
        .map(({ instruction: individual, ...passage }) => ({
          ...passage,
          ...(individual.trim() ? { instruction: individual.trim() } : {}),
        }));
    const result = await api.rewriteDraft({ documentId: baseDocument.documentId, sessionId, input });
    await operations.refetch();
    requestIds.current.delete(signature);
    if (!stillViewingRequest()) return;
    if ('documentRewriteStatus' in result && result.documentRewriteStatus === 'proposal_ready') {
      if (result.targetDocumentId !== baseDocument.documentId) return;
      setRewriteProposal(mapInstantProposal(result));
      addToast(getLangText(LANG_KEYS.DOCUMENT_OPERATION_READY), 'info');
    } else if ('proposal' in result && !('documentRewriteStatus' in result)) {
      setRewriteProposal({
        ...createInstantRewriteProposal(baseDocument, selection, result.proposal.body),
        expectedRevision: baseDocument.revision,
        metadata: result.proposal,
      });
      addToast(getLangText(LANG_KEYS.DOCUMENT_REVISION_COMPARE_NOTICE), 'info');
    } else if ('documentBatchInfo' in result) addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_ACCEPTED), 'info', 5000);
    if (!('proposal' in result))
      setComparison({
        documentId: baseDocument.documentId,
        before: toEditorState(baseDocument),
        instruction,
      });
    setIsComparisonVisible(true);
    setRewriteInstruction('');
  };

  const approveDraft = async () => {
    if (
      isLocalDraft ||
      hasRevisionConflict ||
      !selected ||
      !window.confirm(getLangText(LANG_KEYS.CONFIRM_APPROVE_DOCUMENT))
    ) {
      return;
    }
    const documentId = selected.documentId;
    const approved = await saveDraftBeforeApproval({
      document: selected,
      isDirty: Boolean(editor && isEditorDirty(selected, editor)),
      expectedRevision: editorRevision,
      getSelectedDocumentId: () => selectedIdRef.current,
      save: async (expectedRevision) => {
        if (!editor) throw new Error('Document editor state is unavailable.');
        const saved = await api.updateDraft({
          documentId,
          sessionId,
          input: { ...toDraftUpdate(editor, expectedRevision), ...recordedMetadataChanges(selected, editor) },
        });
        applyDocumentResponseToEditor(
          documentId,
          selectedIdRef.current,
          toEditorState(saved.documentInfo),
          saved.documentInfo.revision,
          setEditor,
          setEditorRevision,
        );
        return saved.documentInfo;
      },
      approve: async (documentToApprove) => {
        await api.approve({
          documentId: documentToApprove.documentId,
          sessionId,
          expectedRevision: documentToApprove.revision,
        });
      },
    });
    if (!approved && selectedIdRef.current === documentId) {
      addToast(getLangText(LANG_KEYS.DOCUMENT_SAVE_BEFORE_APPROVAL), 'warning');
    }
  };

  const deleteDraft = async () => {
    if (!selected || !window.confirm(getLangText(LANG_KEYS.CONFIRM_DELETE_DOCUMENT))) return;
    if (isLocalDraft) {
      localCreateRequest.current = undefined;
      setLocalDraft(undefined);
      setSelectedId(undefined);
      return;
    }
    const documentId = selected.documentId;
    await api.deleteDraft({ documentId, sessionId });
    addToast(getLangText(LANG_KEYS.DOCUMENT_DELETE_SUCCESS), 'success');
    if (selectedIdRef.current !== documentId) return;
    setSelectedId(undefined);
    setComparison(undefined);
    setIsComparisonVisible(true);
  };

  const lastRequestText = resolveLastDocumentRequest(selected?.documentId, selected?.requestText, comparison);
  const approvedFieldSx: SxProps<Theme> | undefined =
    selected?.status === 'approved'
      ? (theme) => ({
          '& .MuiInputBase-input.Mui-disabled': {
            color: theme.palette.text.primary,
            opacity: 1,
            WebkitTextFillColor: theme.palette.text.primary,
          },
        })
      : undefined;

  const setRetrievalPreference = async (enabled: boolean) => {
    if (!selected || !editor || selected.status === 'archived') return;
    const requestDocumentId = selected.documentId;

    const previousPreference = editor.retrievalEnabled;
    const updatedEditor = { ...editor, retrievalEnabled: enabled };
    setEditor(updatedEditor);

    try {
      if (selected.status === 'draft') {
        if (editorRevision === undefined) {
          setEditor(editor);
          return;
        }
        const result = await api.updateDraft({
          documentId: requestDocumentId,
          sessionId,
          input: {
            ...toDraftUpdate(updatedEditor, editorRevision),
            ...recordedMetadataChanges(selected, updatedEditor),
          },
        });
        applyDocumentResponseToEditor(
          requestDocumentId,
          selectedIdRef.current,
          toEditorState(result.documentInfo),
          result.documentInfo.revision,
          setEditor,
          setEditorRevision,
        );
        return;
      }
      if (selected.status === 'approved') {
        const result = await api.setRetrievalPreference({
          documentId: requestDocumentId,
          sessionId,
          enabled,
        });
        applyDocumentResponseToEditor(
          requestDocumentId,
          selectedIdRef.current,
          toEditorState(result.documentInfo),
          result.documentInfo.revision,
          setEditor,
          setEditorRevision,
        );
      }
    } catch {
      rollbackRetrievalPreference(
        requestDocumentId,
        selectedIdRef.current,
        { ...editor, retrievalEnabled: previousPreference },
        setEditor,
      );
    }
  };

  const proposalResolution = resolveCurrentProposal();
  const reselectionResolution = proposalReselection ? resolveCurrentProposal(proposalReselection) : undefined;

  const dismissPassage = (range = observedRangeRef.current ?? bodyRange) => {
    dismissedRangeRef.current = range;
    setPassageAnchor(undefined);
    setBodyRange({ start: 0, end: 0 });
  };

  const attachPassage = (restoreFocus: boolean) => {
    const range = pendingPassageRef.current ?? observedRangeRef.current ?? bodyRange;
    pendingPassageRef.current = undefined;
    const { start, end } = range;
    const dismissed = dismissedRangeRef.current;
    if (dismissed?.start === start && dismissed.end === end) return;
    if (!selected || !editor || editorRevision === undefined || stalePassages) return;
    if (end <= start || end - start > 20000) {
      setPassageNotice(getLangText(LANG_KEYS.DOCUMENT_PASSAGE_LENGTH));
      return;
    }
    if (passages.length >= 100 || passages.some((p) => start < p.end && end > p.start)) {
      setPassageNotice(getLangText(LANG_KEYS.DOCUMENT_PASSAGE_OVERLAP));
      return;
    }
    if (!passages.length) {
      setPassageSource({ documentId: selected.documentId, editorRevision, originalBody: editor.body });
    }
    setPassages([
      ...passages,
      { id: crypto.randomUUID(), start, end, text: editor.body.slice(start, end), instruction: '' },
    ]);
    setPassageNotice('');
    dismissPassage(range);
    if (restoreFocus) bodyInputRef.current?.focus({ preventScroll: true });
  };

  const selectionViewport = getSelectionViewport();
  // Keep the fallback away from the primary action, including when it flips below the selection.
  const aboveSelection = passageAnchor ? passageAnchor.top - selectionViewport.top : 0;
  const belowSelection = passageAnchor ? selectionViewport.bottom - passageAnchor.bottom : 0;
  const dockAtTop =
    !!passageAnchor && belowSelection < 150 && (aboveSelection > 150 || (aboveSelection < 52 && belowSelection >= 52));
  const passageFallbackAnchor = coarseTouch
    ? new DOMRect(selectionViewport.right - 16, dockAtTop ? selectionViewport.top + 16 : selectionViewport.bottom - 80)
    : undefined;
  const passageLabel = getLangText(LANG_KEYS.DOCUMENT_ADD_PASSAGE);

  return (
    <>
      <Box sx={{ width: '100%', height: '100%', overflowY: 'auto', p: { xs: 1, sm: 2, md: 3 } }}>
        {(operations.isError ||
          (operations.data?.length ?? 0) > 0 ||
          operations.hasNextPage ||
          operations.hasPreviousPage) && (
          <GlassPaper sx={{ mb: 1, p: 1.5 }}>
            <Typography variant="subtitle2">{getLangText(LANG_KEYS.DOCUMENT_OPERATION_TITLE)}</Typography>
            {operations.isError && (
              <Typography role="alert">{getLangText(LANG_KEYS.DOCUMENT_OPERATION_LOAD_FAILED)}</Typography>
            )}
            <Box sx={{ maxHeight: { xs: 220, sm: 320 }, overflowY: 'auto' }}>
              {operations.data?.map((operation) => {
                const legacy = legacyGeneration;
                const hasLegacy =
                  operation.operation === 'generate' &&
                  ['prepared', 'response_saved', 'completed'].includes(operation.status) &&
                  legacy?.clientRequestId === operation.clientRequestId;
                const actions = operationActions(operation, hasLegacy);
                const labels = {
                  prepared: LANG_KEYS.DOCUMENT_OPERATION_PREPARED,
                  processing: LANG_KEYS.DOCUMENT_OPERATION_PROCESSING,
                  response_saved: LANG_KEYS.DOCUMENT_OPERATION_READY,
                  completed: LANG_KEYS.DOCUMENT_OPERATION_COMPLETED,
                  outcome_unknown: LANG_KEYS.DOCUMENT_OPERATION_UNKNOWN,
                  provider_failed: LANG_KEYS.DOCUMENT_OPERATION_FAILED,
                } as const;
                return (
                  <Stack
                    key={`${operation.mode ?? 'instant'}:${operation.clientRequestId}`}
                    direction={{ xs: 'column', sm: 'row' }}
                    spacing={1}
                    sx={{ mt: 1 }}
                  >
                    <Typography role="status" variant="body2" sx={{ flex: 1 }}>
                      {getLangText(
                        operation.operation === 'generate'
                          ? LANG_KEYS.DOCUMENT_OPERATION_GENERATE
                          : LANG_KEYS.DOCUMENT_OPERATION_REWRITE,
                      )}{' '}
                      ·{' '}
                      {getLangText(
                        operation.identityConflict
                          ? LANG_KEYS.DOCUMENT_OPERATION_IDENTITY_CONFLICT
                          : operation.mode === 'batch' && operation.batchStatus
                            ? operation.batchStatus === 'submission_unknown' ||
                              operation.batchFailureKind === 'submission_unknown'
                              ? LANG_KEYS.DOCUMENT_BATCH_SUBMISSION_UNKNOWN
                              : operation.batchStatus === 'completed'
                                ? LANG_KEYS.DOCUMENT_BATCH_COMPLETED
                                : operation.batchStatus === 'partial'
                                  ? LANG_KEYS.DOCUMENT_BATCH_PARTIAL
                                  : operation.batchStatus === 'failed'
                                    ? LANG_KEYS.DOCUMENT_BATCH_FAILED
                                    : operation.batchStatus === 'missing'
                                      ? LANG_KEYS.DOCUMENT_BATCH_MISSING
                                      : operation.batchStatus === 'queued'
                                        ? LANG_KEYS.DOCUMENT_BATCH_ACCEPTED
                                        : LANG_KEYS.DOCUMENT_BATCH_IN_PROGRESS
                            : labels[operation.status],
                      )}{' '}
                      · {new Date(operation.createdAt).toLocaleString(currentLocale)}
                      {!operation.replayable &&
                        !hasLegacy &&
                        !operation.batchStatus &&
                        operation.status !== 'completed' &&
                        ` — ${getLangText(LANG_KEYS.DOCUMENT_OPERATION_UNAVAILABLE)}`}
                    </Typography>
                    {actions.resume && (
                      <GlassButton
                        size="small"
                        disabled={isMutating || operations.action.isPending}
                        onClick={() =>
                          void runDocumentAction(`operation:${operation.clientRequestId}`, () =>
                            runOperation(operation, false),
                          )
                        }
                      >
                        {getLangText(
                          operation.mode === 'batch' && operation.status !== 'prepared'
                            ? LANG_KEYS.DOCUMENT_OPERATION_CHECK
                            : LANG_KEYS.DOCUMENT_OPERATION_RESUME,
                        )}
                      </GlassButton>
                    )}
                    {actions.regenerate && (
                      <GlassButton
                        size="small"
                        disabled={isMutating || operations.action.isPending}
                        onClick={() =>
                          void runDocumentAction(`operation:${operation.clientRequestId}`, () =>
                            runOperation(operation, true),
                          )
                        }
                      >
                        {getLangText(
                          operation.operation === 'rewrite' && operation.mode !== 'batch'
                            ? LANG_KEYS.DOCUMENT_OPERATION_REGENERATE
                            : LANG_KEYS.DOCUMENT_OPERATION_FRESH,
                        )}
                      </GlassButton>
                    )}
                    {actions.open && (
                      <GlassButton
                        size="small"
                        disabled={isMutating}
                        onClick={() =>
                          void runDocumentAction(`operation:${operation.clientRequestId}`, async () => {
                            try {
                              await openOperation(operation);
                            } catch (error) {
                              addToast(
                                getClientErrorMessage(error, getLangText(LANG_KEYS.DOCUMENT_OPERATION_FAILED)),
                                'error',
                              );
                            }
                          })
                        }
                      >
                        {getLangText(LANG_KEYS.DOCUMENT_OPERATION_OPEN)}
                      </GlassButton>
                    )}
                  </Stack>
                );
              })}
            </Box>
            <Stack direction="row" spacing={1}>
              {operations.hasPreviousPage && (
                <GlassButton size="small" onClick={operations.previousPage}>
                  {getLangText(LANG_KEYS.DOCUMENT_OPERATION_PREVIOUS)}
                </GlassButton>
              )}
              {operations.hasNextPage && (
                <GlassButton size="small" onClick={operations.nextPage}>
                  {getLangText(LANG_KEYS.DOCUMENT_OPERATION_MORE)}
                </GlassButton>
              )}
            </Stack>
          </GlassPaper>
        )}
        {documentBatches.map((batch) => (
          <GlassPaper key={batch.batchId} role="status" sx={{ mb: 1, p: 1.5 }}>
            <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
              <Typography variant="body2">
                {batch.completedCount}/{batch.itemCount} ·{' '}
                {batch.progressStage === 'submission_unknown'
                  ? getLangText(LANG_KEYS.DOCUMENT_BATCH_SUBMISSION_UNKNOWN)
                  : batch.progressStage === 'accepted'
                    ? getLangText(LANG_KEYS.DOCUMENT_BATCH_ACCEPTED)
                    : batch.progressStage === 'assembling'
                      ? getLangText(LANG_KEYS.DOCUMENT_BATCH_ASSEMBLING)
                      : batch.progressStage === 'completed'
                        ? getLangText(LANG_KEYS.DOCUMENT_BATCH_COMPLETED)
                        : batch.progressStage === 'partial'
                          ? getLangText(LANG_KEYS.DOCUMENT_BATCH_PARTIAL)
                          : batch.progressStage === 'failed'
                            ? getLangText(
                                batch.failureKind === 'provider_rejected'
                                  ? LANG_KEYS.DOCUMENT_BATCH_PROVIDER_REJECTED
                                  : LANG_KEYS.DOCUMENT_BATCH_FAILED,
                              )
                            : getLangText(LANG_KEYS.DOCUMENT_BATCH_IN_PROGRESS)}
              </Typography>
              <Stack direction="row" spacing={1}>
                {batch.status === 'submission_unknown' && (
                  <GlassButton
                    size="small"
                    disabled={isMutating}
                    onClick={() =>
                      void runDocumentAction(`reconcile:${batch.batchId}`, () =>
                        api.reconcileGenerationBatch({ batchId: batch.batchId, sessionId }),
                      )
                    }
                  >
                    {getLangText(
                      pendingAction === `reconcile:${batch.batchId}`
                        ? LANG_KEYS.PROCESSING
                        : LANG_KEYS.DOCUMENT_BATCH_RECONCILE,
                    )}
                  </GlassButton>
                )}
                {batch.retryEligible && (
                  <GlassButton
                    size="small"
                    disabled={isMutating}
                    onClick={() =>
                      window.confirm(getLangText(LANG_KEYS.DOCUMENT_OPERATION_CHARGE_CONFIRM)) &&
                      void runDocumentAction(`retry:${batch.batchId}`, () =>
                        api.retryGenerationBatch({ batchId: batch.batchId, sessionId }),
                      )
                    }
                  >
                    {getLangText(pendingAction === `retry:${batch.batchId}` ? LANG_KEYS.PROCESSING : LANG_KEYS.RETRY)}
                  </GlassButton>
                )}
              </Stack>
              {batch.status === 'completed' && batch.operation === 'rewrite' && (
                <GlassButton
                  size="small"
                  onClick={() =>
                    void runDocumentAction(`proposal:${batch.batchId}`, async () => {
                      const view = {
                        ...rewriteView.current,
                        documentId: selectedIdRef.current,
                        selectionVersion: selectionVersion.current,
                      };
                      const originalEditor = editorRef.current;
                      const result = await fetchDocumentProposal(batch.batchId, sessionId);
                      const target = result.targetDocumentId
                        ? await api.fetchDocument(result.targetDocumentId)
                        : undefined;
                      if (
                        !sameDocumentRequestView(view, {
                          ...rewriteView.current,
                          documentId: selectedIdRef.current,
                          selectionVersion: selectionVersion.current,
                        }) ||
                        originalEditor !== editorRef.current ||
                        (target && (target.userId !== userId || target.sessionId !== sessionId))
                      )
                        return;
                      if (
                        target &&
                        target.documentId !== selectedIdRef.current &&
                        selected &&
                        editor &&
                        isEditorDirty(selected, editor) &&
                        !window.confirm(getLangText(LANG_KEYS.DOCUMENT_OPERATION_DISCARD_EDIT))
                      )
                        return;
                      setProposalReselection('');
                      setRewriteProposal({
                        documentId: result.targetDocumentId ?? '',
                        batchView: { userId, sessionId },
                        ...(result.batchId && result.proposalItemId
                          ? {
                              metadataSource: { kind: 'batch', batchId: result.batchId, itemId: result.proposalItemId },
                            }
                          : {}),
                        before: result.selection ?? result.originalBody ?? '',
                        originalBody: result.originalBody,
                        after: result.proposal.body,
                        passages: result.passages,
                        replacements: result.proposal.replacements,
                        metadata: result.proposal,
                        ...(result.selection ? { selection: result.selection } : {}),
                        applyAllowed: result.applyAllowed && Boolean(target),
                        expectedRevision: result.expectedRevision,
                        currentRevision: result.currentRevision,
                      });
                      if (target && target.documentId !== selectedIdRef.current) {
                        recordSelectedId(target.documentId);
                        setRagFilter('all');
                        setSelectedId(target.documentId);
                        openSavedEditor(target);
                      }
                    })
                  }
                >
                  {getLangText(LANG_KEYS.DOCUMENT_VIEW_REVISION)}
                </GlassButton>
              )}
              {['failed', 'partial'].includes(batch.status) && (
                <GlassButton size="small" onClick={() => setFailureHistoryOpen(true)}>
                  {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY)}
                </GlassButton>
              )}
            </Stack>
            {batch.itemCount > 0 && batch.status !== 'completed' && (
              <LinearProgress
                variant="determinate"
                value={Math.min(100, (batch.completedCount / batch.itemCount) * 100)}
                aria-label={`${batch.completedCount}/${batch.itemCount}`}
                sx={{ mt: 1 }}
              />
            )}
            {batch.status === 'completed' && batch.operation === 'generate' && batch.resultDocumentId && (
              <GlassButton
                size="small"
                sx={{ mt: 1 }}
                onClick={() =>
                  void runDocumentAction(`result:${batch.batchId}`, async () => {
                    const view = {
                      ...rewriteView.current,
                      documentId: selectedIdRef.current,
                      selectionVersion: selectionVersion.current,
                    };
                    const originalEditor = editorRef.current;
                    if (
                      selected &&
                      selected.documentId !== batch.resultDocumentId &&
                      editor &&
                      isEditorDirty(selected, editor) &&
                      !window.confirm(getLangText(LANG_KEYS.DOCUMENT_OPERATION_DISCARD_EDIT))
                    )
                      return;
                    const resultDocument = await api.fetchDocument(batch.resultDocumentId!);
                    await refetch();
                    if (
                      !sameDocumentRequestView(view, {
                        ...rewriteView.current,
                        documentId: selectedIdRef.current,
                        selectionVersion: selectionVersion.current,
                      }) ||
                      originalEditor !== editorRef.current ||
                      resultDocument.userId !== userId ||
                      resultDocument.sessionId !== sessionId
                    )
                      return;
                    if (selectedIdRef.current === resultDocument.documentId) return;
                    recordSelectedId(resultDocument.documentId);
                    setRagFilter('all');
                    setSelectedId(resultDocument.documentId);
                    openSavedEditor(resultDocument);
                    confirmCompletedDocument(resultDocument.documentId);
                  })
                }
              >
                {getLangText(LANG_KEYS.DOCUMENT_OPEN_RESULT)}
              </GlassButton>
            )}
          </GlassPaper>
        ))}
        <GlassCard sx={{ mb: 2, height: 'auto' }} contentProps={{ sx: { p: 2, '&:last-child': { pb: 2 } } }}>
          <Box sx={{ display: 'grid', gap: 1.5, minWidth: 0 }}>
            {showsSubmissionProgress(pendingSubmission, 'generate') && (
              <Box role="status" aria-label={getLangText(LANG_KEYS.DOCUMENT_GENERATION_SUBMITTING)}>
                <LinearProgress aria-hidden="true" />
                <Typography variant="body2">{getLangText(LANG_KEYS.DOCUMENT_GENERATION_SUBMITTING)}</Typography>
              </Box>
            )}
            <TextField
              label={getLangText(LANG_KEYS.DOCUMENT_GENERATION_REQUEST)}
              value={generationRequest}
              onChange={(event) => setGenerationRequest(event.target.value)}
              multiline
              minRows={2}
              fullWidth
              disabled={isMutating}
              slotProps={{ htmlInput: { maxLength: 5000 } }}
            />
            <Stack spacing={0.25} sx={{ minWidth: 0 }}>
              <Stack direction="row" alignItems="center" sx={{ minWidth: 0, flexWrap: 'nowrap', minHeight: 44 }}>
                <FormControlLabel
                  sx={{ m: 0, whiteSpace: 'nowrap', '& .MuiFormControlLabel-label': { fontSize: '0.875rem' } }}
                  control={
                    <Switch
                      checked={generationMode === 'batch'}
                      onChange={(_, checked) => setGenerationMode(checked ? 'batch' : 'instant')}
                      disabled={isMutating}
                      slotProps={{ input: { role: 'switch', 'aria-label': longAnswerLabel } }}
                    />
                  }
                  label={generationMode === 'batch' ? longAnswerLabel : quickAnswerLabel}
                />
                <IconButton
                  size="small"
                  aria-label={generationHelpLabel}
                  aria-expanded={!!generationHelpAnchor}
                  aria-controls={generationHelpAnchor ? 'document-generation-help' : undefined}
                  onClick={(event) => setGenerationHelpAnchor(event.currentTarget)}
                  sx={{ ml: -0.5, width: 44, height: 44, flexShrink: 0 }}
                >
                  <HelpOutlineIcon fontSize="small" />
                </IconButton>
                <Popover
                  id="document-generation-help"
                  open={!!generationHelpAnchor}
                  anchorEl={generationHelpAnchor}
                  onClose={() => setGenerationHelpAnchor(undefined)}
                  anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
                  slotProps={{ paper: { sx: { p: 2, maxWidth: 340 } } }}
                >
                  <Stack spacing={1.25}>
                    <Typography variant="body2">
                      <strong>{quickAnswerLabel}</strong>
                      <br />
                      {getLangText(LANG_KEYS.DOCUMENT_QUICK_ANSWER_DESCRIPTION)}
                    </Typography>
                    <Typography variant="body2">
                      <strong>{longAnswerLabel}</strong>
                      <br />
                      {getLangText(LANG_KEYS.DOCUMENT_LONG_ANSWER_DESCRIPTION)}
                    </Typography>
                  </Stack>
                </Popover>
                <Box sx={{ flex: { xs: '1 1 0', sm: '1 1 160px' }, minWidth: 0, maxWidth: { xs: 'none', sm: 260 } }}>
                  <AiModelSelector
                    modelName={generationModelName}
                    onAiModel={setGenerationModelName}
                    models={modelCatalog?.models}
                    disabled={isMutating}
                    compact
                  />
                </Box>
              </Stack>
              <Stack
                direction="row"
                alignItems="center"
                spacing={{ xs: 0.25, sm: 1.5 }}
                sx={{ minWidth: 0, flexWrap: 'nowrap' }}
              >
                <GlassButton
                  aria-label={getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY)}
                  onClick={() => setFailureHistoryOpen(true)}
                  sx={{
                    flexShrink: 0,
                    minHeight: 44,
                    minWidth: 0,
                    px: { xs: 0.5, sm: 1.5 },
                    fontSize: { xs: '0.75rem', sm: undefined },
                    whiteSpace: 'nowrap',
                  }}
                >
                  {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY)}
                </GlassButton>
                <GlassButton
                  onClick={openLocalDraft}
                  disabled={!sessionId || isMutating}
                  sx={{ minHeight: 44, px: { xs: 0.5, sm: 1.5 }, fontSize: { xs: '0.75rem', sm: undefined } }}
                >
                  {getLangText(LANG_KEYS.DOCUMENT_WRITE_MANUALLY)}
                </GlassButton>
                <GlassButton
                  aria-label={getLangText(LANG_KEYS.GENERATE_DOCUMENT)}
                  startIcon={<AutoAwesomeOutlinedIcon />}
                  onClick={() => void runDocumentAction('generate', generateDraft)}
                  disabled={isMutating || !!pendingSubmission || !generationOwnerId || !generationRequest.trim()}
                  sx={{
                    flexShrink: 0,
                    minHeight: 44,
                    minWidth: 0,
                    px: { xs: 0.5, sm: 1.5 },
                    fontSize: { xs: '0.75rem', sm: undefined },
                    whiteSpace: 'nowrap',
                    '& .MuiButton-startIcon': { mr: 0.5 },
                  }}
                >
                  {getLangText(LANG_KEYS.GENERATE_DOCUMENT)}
                </GlassButton>
              </Stack>
            </Stack>
          </Box>
        </GlassCard>
        <Dialog
          open={isFailureHistoryOpen}
          onClose={() => setFailureHistoryOpen(false)}
          fullWidth
          maxWidth="sm"
          aria-labelledby="document-failure-history-title"
        >
          <DialogTitle id="document-failure-history-title">
            {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_TITLE)}
          </DialogTitle>
          <DialogContent dividers>
            {failureHistory.isLoading && (
              <Stack direction="row" spacing={1} alignItems="center" role="status" aria-live="polite">
                <CircularProgress size={20} />
                <Typography>{getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_LOADING)}</Typography>
              </Stack>
            )}
            {failureHistory.isError && (
              <Stack spacing={1}>
                <Typography color="error" role="alert">
                  {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_ERROR)}
                </Typography>
                <GlassButton disabled={failureHistory.isFetching} onClick={() => void failureHistory.refetch()}>
                  {getLangText(
                    failureHistory.isFetching ? LANG_KEYS.DOCUMENT_FAILURE_HISTORY_LOADING : LANG_KEYS.RETRY,
                  )}
                </GlassButton>
              </Stack>
            )}
            {!failureHistory.isLoading && !failureHistory.isError && failureHistory.failures.length === 0 && (
              <Typography>{getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_EMPTY)}</Typography>
            )}
            <Stack spacing={2} divider={<Divider flexItem />}>
              {[...new Map(failureHistory.failures.map((failure) => [failure.batchId, failure])).values()].map(
                (failure) => {
                  const failedItems = failureHistory.failures.filter((item) => item.batchId === failure.batchId);
                  return (
                    <Box
                      key={failure.batchId}
                      component="article"
                      aria-label={getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_TITLE)}
                    >
                      <Stack spacing={1}>
                        <Typography variant="body2">
                          {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_MODEL)}: {failure.model}
                        </Typography>
                        <Typography variant="body2">
                          {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_TIME)}:{' '}
                          {new Date(failure.requestedAt).toLocaleString(currentLocale)}
                        </Typography>
                        <Typography variant="body2">
                          {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_STATUS)}:{' '}
                          {getLangText(
                            failure.status === 'partial'
                              ? LANG_KEYS.DOCUMENT_FAILURE_HISTORY_STATUS_PARTIAL
                              : LANG_KEYS.DOCUMENT_FAILURE_HISTORY_STATUS_FAILED,
                          )}
                        </Typography>
                        {failedItems.map((item) => (
                          <Box key={item.itemId}>
                            <Typography variant="subtitle2">
                              {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_REQUEST)}
                            </Typography>
                            <Typography sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                              {item.requestText}
                            </Typography>
                            <Typography variant="subtitle2">
                              {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_DETAIL)}
                            </Typography>
                            <Typography color="error" sx={{ overflowWrap: 'anywhere' }}>
                              {getLangText(
                                {
                                  provider_rejected: LANG_KEYS.DOCUMENT_FAILURE_KIND_PROVIDER_REJECTED,
                                  provider_terminal: LANG_KEYS.DOCUMENT_FAILURE_KIND_PROVIDER_TERMINAL,
                                  invalid_output: LANG_KEYS.DOCUMENT_FAILURE_KIND_INVALID_OUTPUT,
                                  missing_result: LANG_KEYS.DOCUMENT_FAILURE_KIND_MISSING_RESULT,
                                  source_stale: LANG_KEYS.DOCUMENT_FAILURE_KIND_SOURCE_STALE,
                                  submission_unknown: LANG_KEYS.DOCUMENT_FAILURE_KIND_SUBMISSION_UNKNOWN,
                                  recovery_failed: LANG_KEYS.DOCUMENT_FAILURE_KIND_RECOVERY_FAILED,
                                  none: LANG_KEYS.DOCUMENT_FAILURE_KIND_OTHER,
                                }[item.failureKind],
                              )}
                            </Typography>
                            {item.canRecover && (
                              <GlassButton
                                size="small"
                                disabled={failureHistory.recover.isPending}
                                onClick={() => {
                                  if (recoveryRequest.current) return;
                                  const request = new AbortController();
                                  recoveryRequest.current = request;
                                  setRecoveryDialogOpen(true);
                                  failureHistory.recover.mutate({
                                    batchId: failure.batchId,
                                    itemId: item.itemId,
                                    signal: request.signal,
                                  });
                                }}
                              >
                                {getLangText(LANG_KEYS.DOCUMENT_FAILURE_RECOVER)}
                              </GlassButton>
                            )}
                          </Box>
                        ))}
                        <Box>
                          {failure.notificationAcknowledgedAt ? (
                            <Typography color="text.secondary">
                              {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_ACKED)}
                            </Typography>
                          ) : (
                            <GlassButton
                              size="small"
                              disabled={failureHistory.acknowledge.isPending}
                              onClick={() => {
                                if (acknowledging.current) return;
                                acknowledging.current = true;
                                void failureHistory.acknowledge
                                  .mutateAsync(failure.batchId)
                                  .catch(() => undefined)
                                  .finally(() => {
                                    acknowledging.current = false;
                                  });
                              }}
                            >
                              {getLangText(
                                failureHistory.acknowledge.isPending &&
                                  failureHistory.acknowledge.variables === failure.batchId
                                  ? LANG_KEYS.PROCESSING
                                  : LANG_KEYS.DOCUMENT_FAILURE_HISTORY_ACK,
                              )}
                            </GlassButton>
                          )}
                        </Box>
                      </Stack>
                    </Box>
                  );
                },
              )}
            </Stack>
            {failureHistory.acknowledge.isError && (
              <Typography sx={{ mt: 1 }} color="error" role="alert">
                {getLangText(LANG_KEYS.DOCUMENT_FAILURE_HISTORY_ACK_ERROR)}
              </Typography>
            )}
            {failureHistory.hasNextPage && (
              <GlassButton
                sx={{ mt: 2 }}
                disabled={failureHistory.isFetchingNextPage}
                onClick={() => void failureHistory.fetchNextPage({ cancelRefetch: false })}
              >
                {getLangText(
                  failureHistory.isFetchingNextPage
                    ? LANG_KEYS.DOCUMENT_FAILURE_HISTORY_LOADING
                    : LANG_KEYS.DOCUMENT_FAILURE_HISTORY_MORE,
                )}
              </GlassButton>
            )}
          </DialogContent>
          <DialogActions>
            <GlassButton onClick={() => setFailureHistoryOpen(false)}>{getLangText(LANG_KEYS.CLOSE)}</GlassButton>
          </DialogActions>
        </Dialog>
        <Dialog open={isRecoveryDialogOpen} onClose={closeRecovery} fullWidth maxWidth="md">
          <DialogTitle>{getLangText(LANG_KEYS.DOCUMENT_FAILURE_RESULT)}</DialogTitle>
          <DialogContent>
            {failureHistory.recover.isError && (
              <Typography role="alert" color="error">
                {getLangText(LANG_KEYS.DOCUMENT_FAILURE_RECOVER_ERROR)}
              </Typography>
            )}
            {failureHistory.recover.isPending && (
              <Stack direction="row" spacing={1} alignItems="center" role="status">
                <CircularProgress size={20} aria-hidden="true" />
                <Typography>{getLangText(LANG_KEYS.DOCUMENT_FAILURE_RECOVER_LOADING)}</Typography>
              </Stack>
            )}
            {isRecoveryDialogOpen && recovered && (
              <Stack spacing={1}>
                <Typography variant="h6">{recovered.generated.title}</Typography>
                {recovered.currentSource && (
                  <>
                    <Typography variant="subtitle2">{recovered.currentSource.title}</Typography>
                    <DocumentDiff before={recovered.currentSource.body} after={recovered.generated.body} />
                  </>
                )}
                <RecoveredDocumentBody body={recovered.generated.body} />
              </Stack>
            )}
          </DialogContent>
          <DialogActions>
            <GlassButton onClick={closeRecovery} sx={{ minHeight: 44 }}>
              {getLangText(LANG_KEYS.CLOSE)}
            </GlassButton>
          </DialogActions>
        </Dialog>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems="stretch">
          <GlassCard
            sx={{ flex: { md: '0 0 30%' }, minWidth: 0, height: 'auto' }}
            contentProps={{ sx: { p: 0, '&:last-child': { pb: 0 } } }}
          >
            <Box sx={{ display: 'flex', alignItems: 'stretch' }}>
              <Tabs
                value={ragFilter}
                onChange={(_, value: DocumentRagFilter) => handleRagFilterChange(value)}
                variant="fullWidth"
                aria-label={getLangText(LANG_KEYS.USE_IN_CONVERSATION_RAG)}
                sx={{
                  flex: 1,
                  minWidth: 0,
                  minHeight: 44,
                  '& .MuiTabs-indicator': { display: 'none' },
                  '& .MuiTab-root': {
                    minWidth: '0 !important',
                    width: '25%',
                    maxWidth: 'none',
                    flex: '1 1 0',
                    minHeight: 44,
                    px: { xs: 0.5, sm: 1 },
                    py: 0.5,
                    position: 'relative',
                    borderRight: 1,
                    borderColor: 'divider',
                    color: 'text.secondary',
                    fontSize: { xs: '0.75rem', sm: '0.875rem' },
                    lineHeight: 1.2,
                    letterSpacing: 0,
                    textTransform: 'none',
                    '&::after': {
                      content: '""',
                      position: 'absolute',
                      right: 0,
                      bottom: 0,
                      left: 0,
                      height: 1,
                      backgroundColor: 'divider',
                      opacity: 1,
                      transition: 'none',
                    },
                  },
                  '& .MuiTab-root.Mui-selected': {
                    color: 'text.primary',
                    backgroundColor: 'background.paper',
                    '&::after': { opacity: 0 },
                  },
                }}
              >
                <Tab disableRipple value="all" label={getLangText(LANG_KEYS.DOCUMENT_FILTER_ALL)} />
                <Tab disableRipple value="included" label={getLangText(LANG_KEYS.DOCUMENT_FILTER_IN_MEMORY)} />
                <Tab disableRipple value="notIncluded" label={getLangText(LANG_KEYS.DOCUMENT_FILTER_EXCLUDED)} />
                <Tab disableRipple value="archived" label={getLangText(LANG_KEYS.DOCUMENT_FILTER_ARCHIVED)} />
              </Tabs>
            </Box>
            <Box sx={{ p: 1, pt: 0.5, backgroundColor: 'background.paper' }}>
              {isLoading || (loadError && !data && isFetching) ? (
                <Typography role="status" sx={{ p: 2 }}>
                  {getLangText(LANG_KEYS.LOADING_DOCUMENTS)}
                </Typography>
              ) : loadError && !data ? (
                <Stack spacing={1} sx={{ p: 2 }}>
                  <Typography color="error" role="alert">
                    {loadError}
                  </Typography>
                  <GlassButton onClick={() => void refetch()}>{getLangText(LANG_KEYS.RETRY)}</GlassButton>
                </Stack>
              ) : filteredDocuments.length ? (
                <List disablePadding>
                  {filteredDocuments.map((document) => (
                    <ListItemButton
                      key={document.documentId}
                      sx={{ minHeight: 44, px: { xs: 1, sm: 1.5 } }}
                      selected={document.documentId === selected?.documentId}
                      aria-current={document.documentId === selected?.documentId ? 'true' : undefined}
                      onClick={() => {
                        if (
                          documentBatches.some(
                            (batch) =>
                              batch.status === 'completed' &&
                              batch.operation === 'generate' &&
                              batch.resultDocumentId === document.documentId,
                          )
                        ) {
                          confirmCompletedDocument(document.documentId);
                        }
                        if (document.documentId !== selected?.documentId) {
                          setComparison(undefined);
                          setIsComparisonVisible(true);
                          setRewriteInstruction('');
                          openSavedEditor(document);
                        }
                        recordSelectedId(document.documentId);
                        setSelectedId(document.documentId);
                      }}
                    >
                      <ListItemText
                        primary={
                          document.documentId === LOCAL_DRAFT_ID
                            ? localDraft?.title.trim() || getLangText(LANG_KEYS.NEW_DOCUMENT)
                            : document.title
                        }
                        slotProps={{
                          primary: {
                            sx: {
                              fontSize: '0.875rem',
                              lineHeight: 1.35,
                              display: '-webkit-box',
                              WebkitBoxOrient: 'vertical',
                              WebkitLineClamp: 2,
                              overflow: 'hidden',
                              overflowWrap: 'anywhere',
                              wordBreak: 'break-word',
                            },
                          },
                        }}
                        secondary={`${document.issuer ?? getLangText(LANG_KEYS.UNKNOWN_DOCUMENT_ISSUER)} · ${getDocumentStatusText(document.status)}`}
                      />
                    </ListItemButton>
                  ))}
                </List>
              ) : (
                <Typography color="text.secondary" sx={{ p: 2 }}>
                  {getLangText(documents.length ? LANG_KEYS.NO_FILTERED_DOCUMENTS : LANG_KEYS.NO_DOCUMENTS)}
                </Typography>
              )}
            </Box>
          </GlassCard>

          <Box sx={{ flex: 1, minWidth: 0 }}>
            {selected && editor ? (
              <GlassCard variant="outlined" sx={{ height: 'auto' }}>
                <Stack spacing={2}>
                  <Stack direction="row" justifyContent="space-between" alignItems="center">
                    <Chip
                      label={getDocumentStatusText(selected.status)}
                      color={selected.status === 'approved' ? 'success' : 'default'}
                      size="small"
                    />
                    <Stack direction="row" spacing={0.5} alignItems="center">
                      <Typography variant="caption" color="text.secondary">
                        {getLangText(
                          selected.origin === 'manual'
                            ? LANG_KEYS.DOCUMENT_ORIGIN_MANUAL
                            : LANG_KEYS.DOCUMENT_ORIGIN_AI,
                        )}
                      </Typography>
                      {comparison?.documentId === selected.documentId && (
                        <GlassButton
                          size="small"
                          startIcon={<DifferenceOutlinedIcon fontSize="small" />}
                          onClick={() => setIsComparisonVisible((visible) => !visible)}
                          aria-expanded={isComparisonVisible}
                          sx={{ minHeight: 44 }}
                        >
                          {getLangText(
                            isComparisonVisible
                              ? LANG_KEYS.HIDE_DOCUMENT_COMPARISON
                              : LANG_KEYS.SHOW_DOCUMENT_COMPARISON,
                          )}
                        </GlassButton>
                      )}
                    </Stack>
                  </Stack>
                  <TextField
                    label={getLangText(LANG_KEYS.DOCUMENT_TITLE)}
                    value={editor.title}
                    onChange={(event) => setEditor({ ...editor, title: event.target.value })}
                    disabled={selected.status !== 'draft' || isMutating}
                    sx={approvedFieldSx}
                    fullWidth
                  />
                  {!isLocalDraft &&
                    getRecordedMetadataFields(selected).map((key) =>
                      key === 'claimMode' ? (
                        <TextField
                          key={key}
                          select
                          label={metadataLabels[key]}
                          value={editor.claimMode}
                          onChange={(event) => {
                            const mode = DOCUMENT_CLAIM_MODES.find((item) => item === event.target.value);
                            if (mode) setEditor({ ...editor, claimMode: mode });
                          }}
                          disabled={selected.status !== 'draft' || isMutating}
                          sx={approvedFieldSx}
                          fullWidth
                        >
                          {DOCUMENT_CLAIM_MODES.map((mode) => (
                            <MenuItem key={mode} value={mode}>
                              {getDocumentClaimModeText(mode)}
                            </MenuItem>
                          ))}
                        </TextField>
                      ) : key === 'timelineOrder' ? (
                        <TextField
                          key={key}
                          type="number"
                          label={metadataLabels[key]}
                          value={editor.timelineOrder ?? ''}
                          onChange={(event) =>
                            setEditor({
                              ...editor,
                              timelineOrder: event.target.value === '' ? undefined : Number(event.target.value),
                            })
                          }
                          disabled={selected.status !== 'draft' || isMutating}
                          sx={approvedFieldSx}
                          fullWidth
                          slotProps={{ htmlInput: { min: 0, step: 1 } }}
                        />
                      ) : (
                        <TextField
                          key={key}
                          label={metadataLabels[key]}
                          value={editor[key] ?? ''}
                          onChange={(event) => setEditor({ ...editor, [key]: event.target.value })}
                          disabled={selected.status !== 'draft' || isMutating}
                          sx={approvedFieldSx}
                          fullWidth
                        />
                      ),
                    )}
                  {selected.status === 'draft' ? (
                    <>
                      <TextField
                        label={getLangText(LANG_KEYS.DOCUMENT_CONTENT)}
                        value={editor.body}
                        inputRef={bodyInputRef}
                        onKeyDown={(event) => {
                          const button = passageButtonRef.current ?? passageFallbackRef.current;
                          if (
                            event.key === 'Tab' &&
                            !event.shiftKey &&
                            !stalePassages &&
                            bodyRange.end > bodyRange.start &&
                            button &&
                            !button.disabled
                          ) {
                            event.preventDefault();
                            button.focus();
                          }
                          if (event.key === 'Escape' && bodyRange.end > bodyRange.start) dismissPassage();
                        }}
                        onPointerDown={() => {
                          pendingPassageRef.current = undefined;
                          dismissedRangeRef.current = undefined;
                          observedRangeRef.current = undefined;
                        }}
                        onChange={(event) => {
                          dismissedRangeRef.current = undefined;
                          observedRangeRef.current = undefined;
                          setPassageAnchor(undefined);
                          setEditor({ ...editor, body: event.target.value });
                          setBodyRange({ start: 0, end: 0 });
                        }}
                        onBlur={(event) => {
                          if (
                            pendingPassageRef.current ||
                            (event.relatedTarget &&
                              (event.relatedTarget === passageButtonRef.current ||
                                event.relatedTarget === passageFallbackRef.current))
                          )
                            return;
                          observedRangeRef.current = undefined;
                          setPassageAnchor(undefined);
                          setBodyRange({ start: 0, end: 0 });
                        }}
                        onSelect={(event) => {
                          syncSelection(event.target as HTMLTextAreaElement);
                        }}
                        multiline
                        minRows={14}
                        fullWidth
                        disabled={isMutating}
                      />

                      {!isLocalDraft &&
                        bodyRange.end > bodyRange.start &&
                        !isMutating &&
                        [
                          { anchor: passageAnchor, fallback: false },
                          { anchor: passageFallbackAnchor, fallback: true },
                        ].map(
                          ({ anchor, fallback }) =>
                            anchor && (
                              <Popper
                                key={fallback ? 'fallback' : 'selection'}
                                open
                                placement={fallback && dockAtTop ? 'bottom-end' : 'top-end'}
                                anchorEl={{ getBoundingClientRect: () => anchor }}
                                popperOptions={{ strategy: 'fixed' }}
                                modifiers={[
                                  { name: 'offset', options: { offset: [0, 5] } },
                                  { name: 'preventOverflow', options: { padding: 8, mainAxis: true, altAxis: false } },
                                  {
                                    name: 'flip',
                                    enabled: !fallback,
                                    options: { fallbackPlacements: ['bottom-end'], padding: 8 },
                                  },
                                  {
                                    name: 'clampToViewport',
                                    enabled: true,
                                    phase: 'main',
                                    requires: ['popperOffsets'],
                                    fn: ({ state }) => {
                                      const offsets = state.modifiersData.popperOffsets;
                                      if (!offsets) return;
                                      const viewport = getSelectionViewport();
                                      offsets.x = Math.max(
                                        viewport.left + 8,
                                        Math.min(offsets.x, viewport.right - state.rects.popper.width - 8),
                                      );
                                      offsets.y = Math.max(
                                        viewport.top + 8,
                                        Math.min(offsets.y, viewport.bottom - state.rects.popper.height - 8),
                                      );
                                    },
                                  },
                                ]}
                                sx={{ zIndex: 1500 }}
                              >
                                <GlassButton
                                  ref={fallback ? passageFallbackRef : passageButtonRef}
                                  aria-label={
                                    fallback ? getLangText(LANG_KEYS.DOCUMENT_ADD_PASSAGE_ALTERNATE) : undefined
                                  }
                                  disabled={stalePassages}
                                  onPointerDown={(event) => {
                                    pendingPassageRef.current = observedRangeRef.current ?? bodyRange;
                                    event.preventDefault();
                                  }}
                                  onPointerCancel={() => {
                                    pendingPassageRef.current = undefined;
                                  }}
                                  startIcon={<FormatQuoteIcon fontSize="small" />}
                                  onKeyDown={(event) => {
                                    if (event.key === 'Escape') {
                                      dismissPassage();
                                      bodyInputRef.current?.focus({ preventScroll: true });
                                    }
                                  }}
                                  onClick={(event) => attachPassage(document.activeElement === event.currentTarget)}
                                >
                                  {passageLabel}
                                </GlassButton>
                              </Popper>
                            ),
                        )}
                    </>
                  ) : (
                    <Box>
                      <Typography variant="caption" color="text.secondary">
                        {getLangText(LANG_KEYS.DOCUMENT_CONTENT)}
                      </Typography>
                      <SafeRichText text={editor.body} sx={{ mt: 0.5 }} />
                    </Box>
                  )}
                  {comparison?.documentId === selected.documentId && isComparisonVisible && (
                    <DocumentDiff before={editorToDiffText(comparison.before)} after={editorToDiffText(editor)} />
                  )}
                  {rewriteProposal && rewriteProposal.documentId === selected.documentId && (
                    <GlassPaper sx={{ p: 2 }}>
                      <Typography variant="subtitle2">{getLangText(LANG_KEYS.DOCUMENT_COMPARE_AI_REVISION)}</Typography>
                      {rewriteProposal.latestUserBody && (
                        <>
                          <Typography variant="caption">{getLangText(LANG_KEYS.DOCUMENT_LATEST_USER_TEXT)}</Typography>
                          <TextField
                            value={rewriteProposal.latestUserBody}
                            multiline
                            minRows={4}
                            slotProps={{ input: { readOnly: true } }}
                          />
                        </>
                      )}
                      {rewriteProposal.passages?.length ? (
                        rewriteProposal.passages.map((passage, index) => (
                          <Box key={passage.id}>
                            <Typography>
                              {index + 1}. {passage.start}–{passage.end}
                            </Typography>
                            <DocumentDiff
                              before={passage.text}
                              after={rewriteProposal.replacements?.find((item) => item.id === passage.id)?.text ?? ''}
                            />
                          </Box>
                        ))
                      ) : (
                        <DocumentDiff before={rewriteProposal.before} after={rewriteProposal.after} />
                      )}
                      {rewriteProposal.metadata &&
                        Object.entries(
                          eligibleProposalMetadataSource(
                            rewriteProposal.metadataSource,
                            rewriteProposal.expectedRevision,
                            selected.revision,
                          )
                            ? proposalMetadataUpdate(selected, rewriteProposal.metadata)
                            : {},
                        ).map(([key, value]) => (
                          <Typography key={key} variant="body2">
                            {metadataLabels[key] ?? key}: {String(value)}
                          </Typography>
                        ))}
                      {rewriteProposal.selection &&
                        rewriteProposal.expectedRevision !== selected.revision &&
                        proposalResolution.body != undefined && (
                          <Typography role="status" variant="body2">
                            {getLangText(LANG_KEYS.DOCUMENT_REVISION_PASSAGE_ONLY)}
                          </Typography>
                        )}
                      {proposalResolution.reason && (
                        <Typography role="alert" color="warning.main">
                          {proposalResolution.reason === 'unavailable'
                            ? getLangText(LANG_KEYS.DOCUMENT_REVISION_UNAPPLICABLE)
                            : proposalResolution.reason === 'revision'
                              ? getLangText(LANG_KEYS.DOCUMENT_REVISION_VERSION_CHANGED)
                              : rewriteProposal.selection
                                ? getLangText(LANG_KEYS.DOCUMENT_REVISION_PASSAGE_NOT_FOUND)
                                : getLangText(LANG_KEYS.DOCUMENT_REVISION_ORIGINAL_CHANGED)}
                        </Typography>
                      )}
                      <Stack spacing={1}>
                        <GlassButton
                          onClick={() => void applyRewriteProposal()}
                          disabled={isMutating || proposalResolution.body == undefined}
                        >
                          {getLangText(LANG_KEYS.DOCUMENT_APPLY_REVISION)}
                        </GlassButton>
                        {rewriteProposal.selection && proposalResolution.reason === 'conflict' && (
                          <>
                            <TextField
                              label={getLangText(LANG_KEYS.DOCUMENT_REPLACEMENT_PASSAGE)}
                              value={proposalReselection}
                              onChange={(event) => setProposalReselection(event.target.value)}
                              multiline
                              size="small"
                            />
                            <GlassButton
                              disabled={isMutating || !proposalReselection || reselectionResolution?.body == undefined}
                              onClick={() => void applyRewriteProposal(proposalReselection)}
                            >
                              {getLangText(LANG_KEYS.DOCUMENT_APPLY_SELECTED_PASSAGE)}
                            </GlassButton>
                          </>
                        )}
                      </Stack>
                    </GlassPaper>
                  )}
                  {isLocalDraft && (
                    <Typography role="status">{getLangText(LANG_KEYS.DOCUMENT_FIRST_SAVE_REQUIRED)}</Typography>
                  )}
                  {hasRevisionConflict && !isMutating && (
                    <Typography role="status" color="warning.main">
                      {getLangText(LANG_KEYS.DOCUMENT_EDIT_PRESERVED)}
                    </Typography>
                  )}
                  {selected.status === 'draft' && !isLocalDraft && (
                    <GlassPaper sx={{ p: 2 }}>
                      <Stack spacing={1}>
                        {showsSubmissionProgress(
                          pendingSubmission,
                          'rewrite',
                          submissionDocumentId,
                          selected.documentId,
                        ) && (
                          <Box role="status" aria-label={getLangText(LANG_KEYS.DOCUMENT_REWRITE_SUBMITTING)}>
                            <LinearProgress aria-hidden="true" />
                            <Typography variant="body2">
                              {getLangText(LANG_KEYS.DOCUMENT_REWRITE_SUBMITTING)}
                            </Typography>
                          </Box>
                        )}
                        <Typography variant="body2">{getLangText(LANG_KEYS.DOCUMENT_PASSAGE_SELECT_HELP)}</Typography>
                        {stalePassages && (
                          <Typography role="alert">{getLangText(LANG_KEYS.DOCUMENT_PASSAGE_STALE_HELP)}</Typography>
                        )}
                        {passageNotice && <Typography role="alert">{passageNotice}</Typography>}
                        {lastRequestText && (
                          <TextField
                            label={getLangText(LANG_KEYS.LAST_DOCUMENT_REQUEST)}
                            value={lastRequestText}
                            multiline
                            maxRows={3}
                            fullWidth
                            size="small"
                            slotProps={{ input: { readOnly: true } }}
                          />
                        )}
                        <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1 }}>
                          {passages.map((passage, index) => (
                            <Stack key={passage.id} spacing={1} sx={{ p: 1 }}>
                              <Stack direction="row" alignItems="center" spacing={1}>
                                <Typography variant="caption">
                                  {index + 1}. {passage.start}–{passage.end}
                                </Typography>
                                <Tooltip title={formatLang(LANG_KEYS.DOCUMENT_PASSAGE_REMOVE, { index: index + 1 })}>
                                  <IconButton
                                    aria-label={formatLang(LANG_KEYS.DOCUMENT_PASSAGE_REMOVE, { index: index + 1 })}
                                    sx={{ width: 44, height: 44 }}
                                    onClick={() => {
                                      const remaining = passages.filter((item) => item.id !== passage.id);
                                      setPassages(remaining);
                                      if (!remaining.length) setPassageSource(undefined);
                                    }}
                                  >
                                    ×
                                  </IconButton>
                                </Tooltip>
                              </Stack>
                              <Typography
                                component="blockquote"
                                sx={{
                                  m: 0,
                                  pl: 1.5,
                                  borderLeft: 3,
                                  borderColor: 'primary.main',
                                  whiteSpace: 'pre-wrap',
                                  overflowWrap: 'anywhere',
                                }}
                              >
                                &gt; {passage.text}
                              </Typography>
                              <TextField
                                placeholder={getLangText(LANG_KEYS.DOCUMENT_PASSAGE_CHANGE_PROMPT)}
                                variant="standard"
                                multiline
                                fullWidth
                                slotProps={{
                                  input: { disableUnderline: true },
                                  htmlInput: {
                                    'aria-label': formatLang(LANG_KEYS.DOCUMENT_PASSAGE_INSTRUCTION, {
                                      index: index + 1,
                                    }),
                                  },
                                }}
                                value={passage.instruction}
                                inputProps={{ maxLength: 5000 }}
                                onChange={(event) =>
                                  setPassages(
                                    passages.map((item) =>
                                      item.id === passage.id ? { ...item, instruction: event.target.value } : item,
                                    ),
                                  )
                                }
                              />
                            </Stack>
                          ))}
                          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1} alignItems={{ md: 'center' }}>
                            <TextField
                              select
                              label={getLangText(LANG_KEYS.DOCUMENT_REWRITE_PURPOSE)}
                              value={rewritePurpose}
                              onChange={(event) => setRewritePurpose(event.target.value as 'evidence' | 'style')}
                              disabled={isMutating}
                              size="small"
                            >
                              <MenuItem value="evidence">
                                {getLangText(LANG_KEYS.DOCUMENT_REWRITE_PURPOSE_EVIDENCE)}
                              </MenuItem>
                              <MenuItem value="style">{getLangText(LANG_KEYS.DOCUMENT_REWRITE_PURPOSE_STYLE)}</MenuItem>
                            </TextField>
                            <TextField
                              placeholder={getLangText(LANG_KEYS.DOCUMENT_REWRITE_INSTRUCTION)}
                              variant="standard"
                              slotProps={{
                                input: { disableUnderline: true },
                                htmlInput: { 'aria-label': getLangText(LANG_KEYS.DOCUMENT_REWRITE_INSTRUCTION) },
                              }}
                              value={rewriteInstruction}
                              onChange={(event) => setRewriteInstruction(event.target.value)}
                              multiline
                              minRows={2}
                              fullWidth
                              disabled={isMutating}
                              inputProps={{ maxLength: 5000 }}
                            />
                            <FormControlLabel
                              sx={{
                                m: 0,
                                whiteSpace: 'nowrap',
                                '& .MuiFormControlLabel-label': { fontSize: '0.875rem' },
                              }}
                              control={
                                <Switch
                                  checked={rewriteMode === 'batch'}
                                  disabled={isMutating}
                                  onChange={(_, checked) => setRewriteMode(checked ? 'batch' : 'instant')}
                                  slotProps={{ input: { role: 'switch', 'aria-label': longAnswerLabel } }}
                                />
                              }
                              label={rewriteMode === 'batch' ? longAnswerLabel : quickAnswerLabel}
                            />
                            <GlassButton
                              startIcon={<AutoAwesomeOutlinedIcon />}
                              aria-label={getLangText(LANG_KEYS.DOCUMENT_EDIT)}
                              onClick={() => void runDocumentAction('rewrite', rewriteDraft)}
                              disabled={
                                isMutating ||
                                !!pendingSubmission ||
                                hasRevisionConflict ||
                                (!rewriteInstruction.trim() &&
                                  !passages.some((passage) => passage.instruction.trim())) ||
                                stalePassages
                              }
                              sx={{ flexShrink: 0 }}
                            >
                              {pendingSubmission === 'rewrite'
                                ? getLangText(LANG_KEYS.PROCESSING)
                                : getLangText(LANG_KEYS.DOCUMENT_EDIT)}
                            </GlassButton>
                          </Stack>
                        </Box>
                      </Stack>
                    </GlassPaper>
                  )}
                  {selected.status === 'approved' ? (
                    <FormControlLabel
                      control={
                        <Switch
                          checked={editor.retrievalEnabled}
                          onChange={(_, checked) =>
                            void runDocumentAction('retrieval', () => setRetrievalPreference(checked))
                          }
                          disabled={isMutating}
                        />
                      }
                      label={getLangText(LANG_KEYS.USE_IN_CONVERSATION_RAG)}
                    />
                  ) : selected.status === 'draft' ? (
                    <Typography variant="body2" color="text.secondary">
                      {getLangText(LANG_KEYS.DOCUMENT_MEMORY_AFTER_APPROVAL)}
                    </Typography>
                  ) : null}
                  <Stack direction="row" spacing={1} justifyContent="flex-end" flexWrap="wrap">
                    {selected.status === 'draft' && (
                      <>
                        <GlassButton
                          startIcon={<DeleteOutlineIcon />}
                          onClick={() => void runDocumentAction('delete', deleteDraft)}
                          disabled={isMutating}
                        >
                          {getLangText(
                            pendingAction === 'delete'
                              ? LANG_KEYS.PROCESSING
                              : isLocalDraft
                                ? LANG_KEYS.CANCEL
                                : LANG_KEYS.DELETE,
                          )}
                        </GlassButton>
                        <GlassButton
                          startIcon={<SaveOutlinedIcon />}
                          onClick={() => void runDocumentAction('save', saveDraft)}
                          disabled={isMutating || !editor.title.trim()}
                        >
                          {getLangText(pendingAction === 'save' ? LANG_KEYS.SAVING : LANG_KEYS.SAVE)}
                        </GlassButton>
                        <GlassButton
                          startIcon={<CheckIcon />}
                          onClick={() => void runDocumentAction('approve', approveDraft)}
                          disabled={isMutating || isLocalDraft || hasRevisionConflict || !editor.body.trim()}
                        >
                          {getLangText(pendingAction === 'approve' ? LANG_KEYS.PROCESSING : LANG_KEYS.APPROVE)}
                        </GlassButton>
                      </>
                    )}
                    {selected.status === 'approved' && (
                      <GlassButton
                        startIcon={<ArchiveOutlinedIcon />}
                        onClick={() =>
                          void runDocumentAction('archive', () =>
                            api.archive({ documentId: selected.documentId, sessionId }),
                          )
                        }
                        disabled={isMutating}
                      >
                        {getLangText(pendingAction === 'archive' ? LANG_KEYS.PROCESSING : LANG_KEYS.ARCHIVE)}
                      </GlassButton>
                    )}
                  </Stack>
                </Stack>
              </GlassCard>
            ) : (
              <GlassCard sx={{ height: 'auto' }} contentProps={{ sx: { p: 3, '&:last-child': { pb: 3 } } }}>
                <Typography color="text.secondary">{getLangText(LANG_KEYS.SELECT_OR_CREATE_DOCUMENT)}</Typography>
              </GlassCard>
            )}
          </Box>
        </Stack>
      </Box>
    </>
  );
}
