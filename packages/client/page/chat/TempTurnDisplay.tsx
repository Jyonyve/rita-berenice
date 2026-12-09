// src/client/component/page/chat/TempTurnDisplay.tsx

import CancelIcon from '@mui/icons-material/Cancel';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import EditIcon from '@mui/icons-material/Edit';
import EditNoteIcon from '@mui/icons-material/EditNote';
import NavigateBeforeIcon from '@mui/icons-material/NavigateBefore';
import NavigateNextIcon from '@mui/icons-material/NavigateNext';
import ReplayIcon from '@mui/icons-material/Replay';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import SaveIcon from '@mui/icons-material/Save';
import {
  Box,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  IconButton,
  TextField,
  Chip,
  Typography,
  useTheme,
} from '@mui/material';
import { FC, memo, useEffect, useRef, useState } from 'react';
import { GlassButton, GlassCircularProgress, GlassBox } from '../../layout/component/glass/index.js';
import { getLangText } from '../../util/translateUtils.js';
import { parseEntriesToText } from '../../util/chatParseUtils.js';
import { getContinueResponseLabel, getResponseLimitNotice } from './responseLimitCopy.js';
import { LANG_KEYS, REQUEST_CHARACTER_LIMIT, RESPONSE_EDIT_CHARACTER_LIMIT } from '@rita-berenice/shared/config';
import { GENERATION_MEMO_CHARACTER_LIMIT } from '@rita-berenice/shared/api';
import { TempChatTurn, ChatMessageSet } from '@rita-berenice/shared/domain';
import {
  createRequestEditorState,
  highlightContinueSuggestion,
  requestEditorToDraft,
  saveCandidateAndClose,
  selectContinueSuggestion,
  shouldSelectContinueSuggestionForKey,
  shouldShowContinueSuggestion,
  shouldShowUserMessage,
  updateRequestEditorText,
  unwrapContinueChip,
  type RequestEditorState,
} from './actionTurnDisplay.js';
import { ConversationEntry } from './ConversationEntry.js';
import type { ChatDisplayMode } from './chatDisplayMode.js';
import type { PortraitUrlMap } from '@rita-berenice/shared/config';
import { getConversationAvatar } from './conversationAvatarUtils.js';
import { ConversationMessage } from './ConversationMessage.js';
import { ConversationTrackerDisplay } from './ConversationTracker.js';
import { getResponseDisplayEntries } from './responseDisplay.js';
import { isResponseEditAllowed, isResponseEditChangeAllowed } from '@rita-berenice/shared/util';
import { getTrackerDefinition } from './ConversationTracker.js';
import { resolveRenderableTrackerValues } from './ConversationTracker.js';
import { validateTrackerValues } from '@rita-berenice/shared/util';
import {
  shouldHideTempResponse,
  shouldShowRerollControl,
  type RerollDisplayPhase,
  type TempTurnEditState,
} from './rerollDisplay.js';

/**
 * Props for the TempTurnDisplay component.
 */
interface TempTurnDisplayProps {
  tempTurn: TempChatTurn;
  currentTempSetNo: number;
  isProcessing: boolean;
  rerollPhase: RerollDisplayPhase;
  onEditStateChange: (state: TempTurnEditState) => void;
  onSaveTempTurnText: (
    request: import('@rita-berenice/shared/domain').ChatMessage,
    responseText: string,
    trackerValues?: Record<string, string>,
    editSnapshot?: { updatedAt: string; setNo: number },
  ) => Promise<boolean>;
  onRegenerate: (request?: import('@rita-berenice/shared/domain').ChatMessage, note?: string) => Promise<boolean>;
  onContinueResponse: () => void;
  onDelete: () => Promise<void>;
  changeTempSetNo: (index: number) => void;
  displayMode: ChatDisplayMode;
  characterPortraitUrls?: PortraitUrlMap;
  characterAvatarUrls?: PortraitUrlMap;
  profileAvatarUrl?: string;
  userShowName: string;
  localizeDirections?: boolean;
}

/**
 * A component for displaying a temporary chat turn with inline editing capabilities.
 * It now uses dynamic labels and a background color change to indicate text overflow.
 */
export const TempTurnDisplay: FC<TempTurnDisplayProps> = memo(
  ({
    tempTurn,
    currentTempSetNo,
    isProcessing,
    rerollPhase,
    onEditStateChange,
    onSaveTempTurnText,
    onRegenerate,
    onContinueResponse,
    onDelete,
    changeTempSetNo,
    displayMode,
    characterPortraitUrls,
    characterAvatarUrls,
    profileAvatarUrl,
    userShowName,
    localizeDirections,
  }) => {
    const theme = useTheme();
    const [isEditing, setIsEditing] = useState(false);
    const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const mutationInFlight = useRef(false);
    const [requestEditor, setRequestEditor] = useState<RequestEditorState>({
      mode: 'text',
      text: '',
      suggestionOpen: false,
      suggestionActive: false,
    });
    const [responseDraft, setResponseDraft] = useState('');
    const [trackerEditValues, setTrackerEditValues] = useState<Record<string, string>>({});
    const [trackerDirty, setTrackerDirty] = useState(false);
    const editSnapshot = useRef<{ updatedAt: string; setNo: number } | undefined>(undefined);
    const [isConfirmingTracker, setIsConfirmingTracker] = useState(false);
    const [isRerollNoteOpen, setIsRerollNoteOpen] = useState(false);
    const [rerollNote, setRerollNote] = useState('');
    const continueChipRef = useRef<HTMLDivElement>(null);
    const requestInputRef = useRef<HTMLTextAreaElement>(null);
    const currentSet: ChatMessageSet | undefined = tempTurn?.chatTurnSets?.[currentTempSetNo];
    const currentRequest = currentSet?.request;

    useEffect(() => {
      setIsEditing(false);
      setIsRerollNoteOpen(false);
      setRerollNote('');
      onEditStateChange({ isEditing: false, isSaving: false });
    }, [currentTempSetNo, onEditStateChange]);

    useEffect(() => () => onEditStateChange({ isEditing: false, isSaving: false }), [onEditStateChange]);

    useEffect(() => {
      if (!isEditing) return;
      if (requestEditor.mode === 'continue') {
        continueChipRef.current?.focus();
      } else {
        requestInputRef.current?.focus();
        const end = requestInputRef.current?.value.length ?? 0;
        requestInputRef.current?.setSelectionRange(end, end);
      }
    }, [isEditing, requestEditor.mode]);

    if (!currentSet) return null;

    const handleStartEdit = (confirmTracker = false) => {
      if (!currentSet) return;
      editSnapshot.current = { updatedAt: tempTurn.updatedAt, setNo: currentSet.setNo };
      setRequestEditor(createRequestEditorState(currentSet.request));
      setResponseDraft(parseEntriesToText(currentSet.response.entries));
      const tracker = currentSet.response.tracker;
      const definition = tracker ? getTrackerDefinition(tracker) : undefined;
      const values = tracker?.values;
      setTrackerEditValues(
        Object.fromEntries(
          (definition?.fields ?? []).flatMap((field) => {
            const value = values?.[field.key];
            return typeof value === 'string'
              ? [[field.key, value]]
              : typeof value === 'number' || typeof value === 'boolean'
                ? [[field.key, String(value)]]
                : [];
          }),
        ),
      );
      setTrackerDirty(false);
      setIsConfirmingTracker(confirmTracker);
      setIsEditing(true);
      onEditStateChange({ isEditing: true, isSaving: false });
    };

    const handleCancelEdit = () => {
      setIsEditing(false);
      onEditStateChange({ isEditing: false, isSaving: false });
    };
    const handleRegenerate = async () => {
      const completed = await onRegenerate(undefined, rerollNote);
      if (completed) {
        setRerollNote('');
        setIsRerollNoteOpen(false);
      }
    };
    const handleSaveAndExitEdit = async () => {
      if (mutationInFlight.current) return;
      mutationInFlight.current = true;
      setIsSaving(true);
      onEditStateChange({ isEditing: true, isSaving: true });
      let saveSucceeded = false;
      try {
        saveSucceeded = await saveCandidateAndClose(
          () =>
            onSaveTempTurnText(
              requestEditorToDraft(currentSet, requestEditor, userShowName),
              responseDraft,
              trackerDirty || isConfirmingTracker ? trackerEditValues : undefined,
              editSnapshot.current,
            ),
          () => setIsEditing(false),
        );
      } finally {
        mutationInFlight.current = false;
        setIsSaving(false);
        onEditStateChange({ isEditing: !saveSucceeded, isSaving: false });
      }
    };
    const handlePrevSet = () => changeTempSetNo(currentTempSetNo - 1);
    const handleNextSet = () => changeTempSetNo(currentTempSetNo + 1);
    const handleDelete = async () => {
      if (mutationInFlight.current) return;
      mutationInFlight.current = true;
      setIsDeleting(true);
      try {
        await onDelete();
        setIsDeleteDialogOpen(false);
      } catch {
        // The request interceptor surfaces the failure. Keep the confirmation available.
      } finally {
        mutationInFlight.current = false;
        setIsDeleting(false);
      }
    };

    const originalBotText = parseEntriesToText(currentSet.response.entries);
    const requestText = requestEditor.mode === 'text' ? requestEditor.text : '';
    const isUserTextOverflow = requestText.length > REQUEST_CHARACTER_LIMIT;
    const isBotEditInvalid = !isResponseEditAllowed(originalBotText, responseDraft);
    const trackerDefinition = currentSet.response.tracker
      ? getTrackerDefinition(currentSet.response.tracker)
      : undefined;
    const isTrackerEditInvalid =
      (trackerDirty || isConfirmingTracker) &&
      !!trackerDefinition &&
      !validateTrackerValues(trackerDefinition, trackerEditValues);
    const needsTrackerRepair =
      !!currentSet.response.tracker &&
      !!trackerDefinition &&
      (currentSet.response.tracker.status === 'unavailable' ||
        !resolveRenderableTrackerValues(currentSet.response.tracker, trackerDefinition));
    const isConversationMode = displayMode === 'conversation';
    const avatarUrl = currentSet.response
      ? getConversationAvatar(characterAvatarUrls, characterPortraitUrls, currentSet.response.emotion)
      : undefined;
    const displayedRequest =
      currentRequest?.actionKind === 'continue'
        ? {
            ...currentRequest,
            role: 'user' as const,
            showName: getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL),
            entries: [{ type: 'dialogue' as const, prompt: getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL) }],
          }
        : (currentRequest ?? currentSet.request);
    const hideCurrentResponse = shouldHideTempResponse(rerollPhase, !!currentSet.response);

    return (
      <Box
        className={'turnContainer'}
        sx={{
          position: 'relative',
          paddingTop: theme.spacing(4.5),
          '& .hover-buttons': {
            opacity: isEditing ? 1 : 0,
            visibility: isEditing ? 'visible' : 'hidden',
            transition: 'opacity 0.2s, visibility 0.2s',
            '@media (hover: none)': { opacity: 1, visibility: 'visible' },
          },
          ...(!isEditing && {
            '&:hover': { '& .hover-buttons': { opacity: 1, visibility: 'visible' } },
          }),
        }}
      >
        {isEditing ? (
          <GlassBox gap={2}>
            {requestEditor.mode === 'continue' ? (
              <Box sx={{ display: 'flex', alignItems: 'center', minHeight: 56 }}>
                <Chip
                  ref={continueChipRef}
                  label={getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL)}
                  onDelete={() => setRequestEditor(unwrapContinueChip(getLangText(LANG_KEYS.CONTINUE_COMMAND_TEXT)))}
                  onKeyDown={(event) => {
                    if (event.key === 'Backspace') {
                      event.preventDefault();
                      setRequestEditor(unwrapContinueChip(getLangText(LANG_KEYS.CONTINUE_COMMAND_TEXT)));
                    }
                  }}
                  aria-label={getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL)}
                />
              </Box>
            ) : (
              <Box sx={{ position: 'relative' }}>
                <TextField
                  fullWidth
                  multiline
                  maxRows={5}
                  className="chat-turn-editor"
                  label={userShowName}
                  placeholder={getLangText(LANG_KEYS.REQUEST_EDITOR_PLACEHOLDER)}
                  inputRef={requestInputRef}
                  variant="outlined"
                  value={requestEditor.text}
                  onChange={(e) => setRequestEditor((state) => updateRequestEditorText(state, e.target.value))}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown' && shouldShowContinueSuggestion(requestEditor)) {
                      event.preventDefault();
                      setRequestEditor((state) => highlightContinueSuggestion(state));
                      return;
                    }
                    if (
                      event.keyCode !== 229 &&
                      shouldSelectContinueSuggestionForKey(requestEditor, event.key, event.nativeEvent.isComposing)
                    ) {
                      event.preventDefault();
                      setRequestEditor(selectContinueSuggestion());
                    } else if (event.key === 'Escape' && requestEditor.suggestionOpen) {
                      setRequestEditor((state) =>
                        state.mode === 'text' ? { ...state, suggestionOpen: false, suggestionActive: false } : state,
                      );
                    }
                  }}
                  disabled={isProcessing || isSaving}
                  slotProps={{
                    htmlInput: { maxLength: REQUEST_CHARACTER_LIMIT },
                    input: { sx: { fontSize: theme.typography.body2.fontSize } },
                  }}
                  error={isUserTextOverflow}
                  sx={{ mb: 3 }}
                />
                {shouldShowContinueSuggestion(requestEditor) ? (
                  <GlassButton
                    size="small"
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => setRequestEditor(selectContinueSuggestion())}
                    colorVariant={requestEditor.suggestionActive ? 'primary' : 'silver'}
                    sx={{ position: 'absolute', zIndex: 2, top: 8, right: 8 }}
                  >
                    {getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL)}
                  </GlassButton>
                ) : null}
              </Box>
            )}
            <TextField
              fullWidth
              multiline
              maxRows={5}
              className="chat-turn-editor"
              label={currentSet.response.showName}
              variant="outlined"
              value={responseDraft}
              onChange={(e) => {
                if (isResponseEditChangeAllowed(responseDraft, e.target.value)) setResponseDraft(e.target.value);
              }}
              disabled={isProcessing || isSaving}
              slotProps={{
                htmlInput: {
                  maxLength:
                    responseDraft.length > RESPONSE_EDIT_CHARACTER_LIMIT ? undefined : RESPONSE_EDIT_CHARACTER_LIMIT,
                },
                input: { sx: { fontSize: theme.typography.body2.fontSize } },
              }}
              error={isBotEditInvalid}
            />
            {trackerDefinition?.fields.map((field) => (
              <TextField
                key={field.key}
                fullWidth
                multiline={field.presentation !== 'percent'}
                maxRows={field.presentation === 'percent' ? undefined : 5}
                className="chat-turn-editor"
                label={field.label}
                value={trackerEditValues[field.key] ?? ''}
                onChange={(event) => {
                  setTrackerDirty(true);
                  setTrackerEditValues((current) => ({ ...current, [field.key]: event.target.value }));
                }}
                disabled={isProcessing || isSaving}
                inputProps={{ maxLength: 2000, inputMode: field.presentation === 'percent' ? 'decimal' : undefined }}
                sx={{ mt: 1 }}
              />
            ))}
          </GlassBox>
        ) : isConversationMode ? (
          <>
            {shouldShowUserMessage(currentRequest?.actionKind) ? (
              <ConversationMessage
                message={currentSet.request}
                role="user"
                avatarUrl={profileAvatarUrl}
                localizeDirections={localizeDirections}
              />
            ) : (
              <ConversationMessage message={displayedRequest} role="user" avatarUrl={profileAvatarUrl} />
            )}
            {currentSet.response && !hideCurrentResponse ? (
              <ConversationMessage
                message={currentSet.response}
                role="assistant"
                avatarUrl={avatarUrl}
                localizeDirections={localizeDirections}
              />
            ) : !currentSet.response ? (
              <Typography sx={{ fontStyle: 'italic', color: 'gray' }}>
                <GlassCircularProgress size={12} sx={{ mr: 1 }} /> {getLangText(LANG_KEYS.GEN_RESPONSE)}
              </Typography>
            ) : null}
          </>
        ) : (
          <>
            <Box sx={{ mb: 1 }}>
              {shouldShowUserMessage(currentRequest?.actionKind) ? (
                currentSet.request.entries.map((entry, idx) => (
                  <Box key={`req-${idx}`}>
                    <ConversationEntry entry={entry} role="user" localizeDirections={localizeDirections} />
                  </Box>
                ))
              ) : (
                <ConversationEntry
                  entry={{ type: 'dialogue', prompt: getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL) }}
                  role="user"
                />
              )}
            </Box>
            <Box>
              {currentSet.response && !hideCurrentResponse ? (
                <>
                  {getResponseDisplayEntries(currentSet.response).map((entry, idx) => (
                    <Box key={`res-${idx}`}>
                      <ConversationEntry entry={entry} role="assistant" localizeDirections={localizeDirections} />
                    </Box>
                  ))}
                  {currentSet.response.tracker ? (
                    <ConversationTrackerDisplay tracker={currentSet.response.tracker} />
                  ) : null}
                </>
              ) : !currentSet.response ? (
                <Typography sx={{ fontStyle: 'italic', color: 'gray' }}>
                  <GlassCircularProgress size={12} sx={{ mr: 1 }} /> {getLangText(LANG_KEYS.GEN_RESPONSE)}
                </Typography>
              ) : null}
            </Box>
          </>
        )}

        {!isEditing && !hideCurrentResponse && needsTrackerRepair ? (
          <Typography
            component="button"
            variant="caption"
            onClick={() => !isProcessing && handleStartEdit(true)}
            disabled={isProcessing}
            sx={{ display: 'block', mt: 0.5, color: 'primary.main', textDecoration: 'underline' }}
          >
            {getLangText(LANG_KEYS.TRACKER_REVIEW_ACTION)}
          </Typography>
        ) : null}

        {!isEditing && currentSet.response?.generationStatus === 'length_limited' ? (
          <Typography variant="caption" color="warning.main" sx={{ display: 'block', mt: 1 }}>
            {getResponseLimitNotice()}
          </Typography>
        ) : null}

        {!isEditing && isRerollNoteOpen && currentSet.response ? (
          <TextField
            fullWidth
            multiline
            minRows={2}
            size="small"
            label={getLangText(LANG_KEYS.REROLL_NOTE_LABEL)}
            placeholder={getLangText(LANG_KEYS.REROLL_NOTE_PLACEHOLDER)}
            value={rerollNote}
            onChange={(event) => setRerollNote(event.target.value)}
            disabled={isProcessing || isSaving}
            helperText={getLangText(LANG_KEYS.REROLL_NOTE_HELP)}
            slotProps={{ htmlInput: { maxLength: GENERATION_MEMO_CHARACTER_LIMIT } }}
            sx={{ mt: 1, maxWidth: 640 }}
          />
        ) : null}

        <Box
          className="hover-buttons"
          sx={{
            position: 'absolute',
            top: 4,
            right: 4,
            display: 'flex',
            alignItems: 'center',
            gap: '2px',
            p: '1px',
            borderRadius: '6px',
            backgroundColor: 'rgba(255, 255, 255, 0.1)',
            backdropFilter: 'blur(4px)',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
          }}
        >
          {isEditing ? (
            <>
              <IconButton
                size="small"
                onClick={handleCancelEdit}
                disabled={isProcessing || isSaving}
                title={getLangText(LANG_KEYS.CANCEL_EDIT)}
              >
                <CancelIcon sx={{ fontSize: '14px' }} />
              </IconButton>
              <IconButton
                size="small"
                onClick={handleSaveAndExitEdit}
                disabled={
                  isProcessing ||
                  isSaving ||
                  (requestEditor.mode === 'text' && !requestEditor.text.trim()) ||
                  !responseDraft.trim() ||
                  isUserTextOverflow ||
                  isBotEditInvalid ||
                  isTrackerEditInvalid
                }
                title={getLangText(isConfirmingTracker ? LANG_KEYS.TRACKER_CONFIRM_ACTION : LANG_KEYS.SAVE_CHANGES)}
                aria-label={getLangText(
                  isConfirmingTracker ? LANG_KEYS.TRACKER_CONFIRM_ACTION : LANG_KEYS.SAVE_CHANGES,
                )}
                color="secondary"
              >
                <SaveIcon sx={{ fontSize: '14px' }} />
              </IconButton>
            </>
          ) : (
            <>
              {tempTurn.chatTurnSets.length > 1 && (
                <>
                  <IconButton
                    size="small"
                    title={getLangText(LANG_KEYS.PREVIOUS_RESPONSE)}
                    onClick={handlePrevSet}
                    disabled={currentTempSetNo === 0}
                    sx={{
                      transition: 'color 0.2s ease-in-out',
                      '&:hover': {
                        color: theme.palette.warning.light, // Green
                      },
                    }}
                  >
                    <NavigateBeforeIcon sx={{ fontSize: '14px' }} />
                  </IconButton>
                  <Typography
                    variant="caption"
                    sx={{
                      px: 0.5,
                      fontSize: '11px',
                      fontWeight: 500,
                      color: 'rgba(255, 255, 255, 0.8)',
                      userSelect: 'none',
                    }}
                  >
                    {currentTempSetNo + 1}/{tempTurn.chatTurnSets.length}
                  </Typography>
                  <IconButton
                    size="small"
                    title={getLangText(LANG_KEYS.NEXT_RESPONSE)}
                    onClick={handleNextSet}
                    disabled={currentTempSetNo === tempTurn.chatTurnSets.length - 1}
                    sx={{
                      transition: 'color 0.2s ease-in-out',
                      '&:hover': {
                        color: theme.palette.warning.light, // Green
                      },
                    }}
                  >
                    <NavigateNextIcon sx={{ fontSize: '14px' }} />
                  </IconButton>
                </>
              )}
              {currentSet.response && (
                <>
                  {currentSet.response.generationStatus === 'length_limited' ? (
                    <IconButton
                      size="small"
                      onClick={onContinueResponse}
                      disabled={isProcessing}
                      title={getContinueResponseLabel()}
                      aria-label={getContinueResponseLabel()}
                      sx={{ '&:hover': { color: theme.palette.warning.main } }}
                    >
                      <MoreHorizIcon sx={{ fontSize: '14px' }} />
                    </IconButton>
                  ) : null}
                  {/* ✅ EDIT ICON - Turns blue on hover */}
                  <IconButton
                    size="small"
                    onClick={() => handleStartEdit()}
                    disabled={isProcessing}
                    title={getLangText(LANG_KEYS.EDIT_THIS_TURN)}
                    sx={{
                      transition: 'color 0.2s ease-in-out',
                      '&:hover': {
                        color: theme.palette.primary.dark, // Blue
                      },
                    }}
                  >
                    <EditIcon sx={{ fontSize: '14px' }} />
                  </IconButton>
                  <IconButton
                    size="small"
                    onClick={() => setIsDeleteDialogOpen(true)}
                    disabled={isProcessing || isDeleting}
                    title={getLangText(LANG_KEYS.DELETE_TEMP_TURN)}
                    aria-label={getLangText(LANG_KEYS.DELETE_TEMP_TURN)}
                    sx={{ '&:hover': { color: theme.palette.error.main } }}
                  >
                    <DeleteOutlineIcon sx={{ fontSize: '14px' }} />
                  </IconButton>

                  {/* ✅ REGENERATE ICON - Turns green on hover */}
                  {shouldShowRerollControl({ isEditing, isSaving }, !!currentSet.response) ? (
                    <>
                      <IconButton
                        size="small"
                        onClick={() => setIsRerollNoteOpen((open) => !open)}
                        disabled={isProcessing}
                        title={getLangText(LANG_KEYS.REROLL_NOTE_LABEL)}
                        aria-label={getLangText(LANG_KEYS.REROLL_NOTE_LABEL)}
                      >
                        <EditNoteIcon sx={{ fontSize: '16px' }} />
                      </IconButton>
                      <IconButton
                        size="small"
                        onClick={() => void handleRegenerate()}
                        disabled={isProcessing}
                        title={getLangText(LANG_KEYS.REGENERATE_RESPONSE)}
                        aria-label={getLangText(LANG_KEYS.REGENERATE_RESPONSE)}
                        sx={{
                          transition: 'color 0.2s ease-in-out',
                          '&:hover': {
                            color: theme.palette.success.main, // Green
                          },
                        }}
                      >
                        <ReplayIcon sx={{ fontSize: '14px' }} />
                      </IconButton>
                    </>
                  ) : null}
                </>
              )}
            </>
          )}
        </Box>
        <Dialog
          open={isDeleteDialogOpen}
          onClose={() => !isDeleting && setIsDeleteDialogOpen(false)}
          aria-labelledby="delete-temp-turn-dialog-title"
          aria-describedby="delete-temp-turn-dialog-description"
          maxWidth="xs"
          fullWidth
        >
          <DialogTitle id="delete-temp-turn-dialog-title">{getLangText(LANG_KEYS.DELETE_TEMP_TURN)}</DialogTitle>
          <DialogContent>
            <DialogContentText id="delete-temp-turn-dialog-description">
              {getLangText(LANG_KEYS.CONFIRM_DELETE_TEMP_TURN)}
            </DialogContentText>
          </DialogContent>
          <DialogActions>
            <GlassButton onClick={() => setIsDeleteDialogOpen(false)} colorVariant="silver" disabled={isDeleting}>
              {getLangText(LANG_KEYS.CANCEL)}
            </GlassButton>
            <GlassButton
              onClick={() => void handleDelete()}
              colorVariant="primary"
              disabled={isDeleting}
              aria-busy={isDeleting}
            >
              {getLangText(LANG_KEYS.DELETE_TEMP_TURN)}
            </GlassButton>
          </DialogActions>
        </Dialog>
      </Box>
    );
  },
);

TempTurnDisplay.displayName = 'TempTurnDisplay';
