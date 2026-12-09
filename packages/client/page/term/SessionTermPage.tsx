import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Divider,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { FC, useRef, useState } from 'react';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { useLanguage } from '../../provider/LanguageProvider.js';
import { getClientErrorMessage } from '../../util/clientApiHelpers.js';
import { formatLang, getLangText } from '../../util/translateUtils.js';
import type {
  ApplyTermChangeRequest,
  CharacterTermInfo,
  SessionTermInfo,
  TermChangeApplyResult,
  TermChangePreview,
  TermChangeRequest,
} from '@rita-berenice/shared/domain';
import { GlassButton, GlassPaper } from '../../layout/component/glass/index.js';
import { useToast } from '../../provider/ToastProvider.js';
import { TermDeleteDialog } from './TermDeleteDialog.jsx';
import { canDeleteTerm, deleteAffordance, type TermDeleteTarget } from './termDeleteView.js';

type SessionTermPageProps = {
  characterTerms: CharacterTermInfo[];
  sessionTerms: SessionTermInfo[];
  canEditCharacterTerms: boolean;
  onSaveSessionTerm: (
    term: SessionTermInfo | { sessionId: string; koreanTerm: string; initialTerm: string },
  ) => Promise<void>;
  onSaveCharacterTerm: (
    term: CharacterTermInfo | { characterId: string; koreanTerm: string; initialTerm: string },
  ) => Promise<void>;
  sessionId: string;
  characterId: string;
  /**
   * The existing plan/apply contract, not a delete shortcut.
   *
   * Both calls assert character ownership server-side, which is why the page only receives them when
   * `canEditCharacterTerms` holds.
   */
  onPreviewTermChange?: (request: TermChangeRequest) => Promise<TermChangePreview>;
  onApplyTermChange?: (request: ApplyTermChangeRequest) => Promise<TermChangeApplyResult>;
  /**
   * Refetch both lists after an applied delete.
   *
   * A delete is character-scoped, so it can remove rows from the session list as well as the character
   * one, and a stale row left on screen would invite a second delete of a mapping that no longer exists.
   */
  onCharacterTermsChanged?: () => void;
};

type Draft = { koreanTerm: string; englishTerm: string };

const TermRows: FC<{
  terms: (CharacterTermInfo | SessionTermInfo)[];
  editable: boolean;
  onSave: (term: CharacterTermInfo | SessionTermInfo, draft: Draft) => Promise<void>;
  /**
   * Opens the delete confirmation for a persisted row.
   *
   * Absent means the Delete button is not rendered at all, which is the correct state for an
   * unsaved "add a new term" row and for a viewer the server would refuse anyway: a delete is planned
   * and applied against the *character*, so the server asserts character ownership on both calls and
   * offering the button to anyone else would only produce a rejection.
   */
  onDelete?: (term: CharacterTermInfo | SessionTermInfo) => void;
}> = ({ terms, editable, onSave, onDelete }) => {
  const { lang } = useLanguage();
  const { addToast } = useToast();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [editing, setEditing] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState<string>();
  const update = (term: CharacterTermInfo | SessionTermInfo, value: Partial<Draft>) =>
    setDrafts((current) => {
      const previous = current[term.termId] ?? { koreanTerm: term.koreanTerm, englishTerm: term.englishTerm };
      return { ...current, [term.termId]: { ...previous, ...value } };
    });
  return (
    <Stack spacing={1}>
      {terms.map((term) => {
        const draft = drafts[term.termId] ?? { koreanTerm: term.koreanTerm, englishTerm: term.englishTerm };
        const isEditing = Boolean(editing[term.termId]);
        return (
          <GlassPaper key={term.termId} sx={{ p: 1.5 }}>
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: 'auto minmax(0, 1fr) auto', sm: 'auto minmax(0, 1fr) auto' },
                gap: 1,
                alignItems: 'center',
              }}
            >
              {isEditing ? (
                <Typography variant="body2" color="text.secondary">
                  {getLangText(LANG_KEYS.TERM_SESSION_SOURCE, lang)}
                </Typography>
              ) : (
                <Box />
              )}
              {isEditing ? null : (
                <Typography sx={{ overflowWrap: 'anywhere', fontSize: '1rem', lineHeight: 1.6 }}>
                  {term.koreanTerm}
                </Typography>
              )}
              {isEditing ? (
                <TextField
                  size="small"
                  inputProps={{ 'aria-label': getLangText(LANG_KEYS.TERM_SESSION_SOURCE, lang) }}
                  value={draft.koreanTerm}
                  disabled={!editable || Boolean(saving)}
                  onChange={(e) => update(term, { koreanTerm: e.target.value })}
                  fullWidth
                />
              ) : null}
              <Box sx={{ gridColumn: 1, gridRow: 2, visibility: isEditing ? 'visible' : 'hidden' }}>
                <Typography variant="body2" color="text.secondary">
                  {getLangText(LANG_KEYS.TERM_SESSION_ENGLISH, lang)}
                </Typography>
              </Box>
              {isEditing ? null : (
                <Typography
                  sx={{ gridColumn: 2, gridRow: 2, overflowWrap: 'anywhere', fontSize: '1rem', lineHeight: 1.6 }}
                >
                  {term.englishTerm}
                </Typography>
              )}
              {isEditing ? (
                <TextField
                  size="small"
                  inputProps={{ 'aria-label': getLangText(LANG_KEYS.TERM_SESSION_ENGLISH, lang) }}
                  value={draft.englishTerm}
                  disabled={!editable || Boolean(saving)}
                  onChange={(e) => update(term, { englishTerm: e.target.value })}
                  fullWidth
                  sx={{ gridColumn: 2, gridRow: 2 }}
                />
              ) : null}
              {editable && !isEditing ? (
                <GlassButton
                  size="small"
                  onClick={() => {
                    setDrafts((current) => ({
                      ...current,
                      [term.termId]: { koreanTerm: term.koreanTerm, englishTerm: term.englishTerm },
                    }));
                    setEditing((current) => ({ ...current, [term.termId]: true }));
                  }}
                >
                  {getLangText(LANG_KEYS.TERM_SESSION_EDIT, lang)}
                </GlassButton>
              ) : null}
              {isEditing || (!editable && onDelete) ? (
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ gridColumn: 3, gridRow: '1 / span 2', alignItems: 'stretch' }}
                >
                  {isEditing ? (
                    <GlassButton
                      colorVariant="gold"
                      size="small"
                      sx={{
                        width: 'auto',
                        minWidth: { xs: 56, sm: 'auto' },
                        px: { xs: 1, sm: 1.5 },
                        height: { xs: '100%', sm: 'auto' },
                        flexShrink: 0,
                      }}
                      disabled={!draft.koreanTerm.trim() || !draft.englishTerm.trim() || Boolean(saving)}
                      onClick={async () => {
                        setSaving(term.termId);
                        try {
                          await onSave(term, draft);
                          setDrafts((current) => ({ ...current, [term.termId]: draft }));
                          setEditing((current) => ({ ...current, [term.termId]: false }));
                        } catch (e) {
                          addToast(
                            getClientErrorMessage(e, getLangText(LANG_KEYS.TERM_SESSION_SAVE_ERROR, lang)),
                            'error',
                          );
                        } finally {
                          setSaving(undefined);
                        }
                      }}
                    >
                      {getLangText(LANG_KEYS.TERM_SESSION_SAVE, lang)}
                    </GlassButton>
                  ) : null}
                  {/* Delete sits beside Save and never replaces it: a correction and a removal are
                      different decisions, and a reviewer who wants one must not have to undo the other.
                      The handler is passed only where the server would accept a delete, so an unsaved row
                      and a non-owner simply have no button rather than a button that fails. The term is
                      the stored one, never an unsaved draft edit, because the draft may name a different
                      Korean term than the row it edits. */}
                  {onDelete && canDeleteTerm(term) ? (
                    <GlassButton
                      colorVariant="error"
                      size="small"
                      aria-label={formatLang(LANG_KEYS.TERM_SESSION_DELETE_ARIA, { term: term.koreanTerm }, lang)}
                      title={getLangText(LANG_KEYS.TERM_SESSION_DELETE_TITLE, lang)}
                      sx={{
                        width: 'auto',
                        minWidth: { xs: 56, sm: 'auto' },
                        px: { xs: 1, sm: 1.5 },
                        height: { xs: '100%', sm: 'auto' },
                        flexShrink: 0,
                      }}
                      disabled={Boolean(saving)}
                      onClick={() => onDelete(term)}
                    >
                      {getLangText(LANG_KEYS.TERM_SESSION_DELETE, lang)}
                    </GlassButton>
                  ) : null}
                </Stack>
              ) : null}
            </Box>
          </GlassPaper>
        );
      })}
    </Stack>
  );
};

export const SessionTermPage: FC<SessionTermPageProps> = ({
  characterTerms,
  sessionTerms,
  canEditCharacterTerms,
  onSaveSessionTerm,
  onSaveCharacterTerm,
  sessionId,
  characterId,
  onPreviewTermChange,
  onApplyTermChange,
  onCharacterTermsChanged,
}) => {
  const { lang } = useLanguage();
  const [newSession, setNewSession] = useState<Draft>({ koreanTerm: '', englishTerm: '' });
  const [newCharacter, setNewCharacter] = useState<Draft>({ koreanTerm: '', englishTerm: '' });
  const [addingSession, setAddingSession] = useState(false);
  const [addingCharacter, setAddingCharacter] = useState(false);
  const addingRef = useRef({ session: false, character: false });
  const [error, setError] = useState<string>();
  const [deleteTarget, setDeleteTarget] = useState<TermDeleteTarget>();
  /**
   * Delete is offered only where the server would accept one.
   *
   * Both `previewTermChange` and `applyTermChange` assert character ownership, so a non-owner has no
   * reachable delete: the button would be a rejection waiting to happen. The "add a new term" row has no
   * `onDelete` at all for the same reason in the other direction — an unsaved term has no canonical row,
   * so there is nothing to delete.
   */
  const deleteAffordable = deleteAffordance({
    canEditCharacterTerms,
    hasPreviewContract: Boolean(onPreviewTermChange),
    hasApplyContract: Boolean(onApplyTermChange),
  });
  const openDelete = (term: CharacterTermInfo | SessionTermInfo, scopeType: TermDeleteTarget['scopeType']) => {
    setError(undefined);
    setDeleteTarget({
      characterId,
      koreanTerm: term.koreanTerm,
      storedSpellings: [term.englishTerm],
      scopeType,
    });
  };
  const save = async (scope: 'session' | 'character') => {
    const draft = scope === 'session' ? newSession : newCharacter;
    if (!draft.koreanTerm.trim() || !draft.englishTerm.trim()) return;
    if (addingRef.current[scope]) return;
    addingRef.current[scope] = true;
    const setAdding = scope === 'session' ? setAddingSession : setAddingCharacter;
    try {
      setAdding(true);
      setError(undefined);
      if (scope === 'session') {
        await onSaveSessionTerm({
          sessionId,
          koreanTerm: draft.koreanTerm.trim(),
          initialTerm: draft.englishTerm.trim(),
        });
        setNewSession({ koreanTerm: '', englishTerm: '' });
      } else {
        await onSaveCharacterTerm({
          characterId,
          koreanTerm: draft.koreanTerm.trim(),
          initialTerm: draft.englishTerm.trim(),
        });
        setNewCharacter({ koreanTerm: '', englishTerm: '' });
      }
    } catch (e) {
      setError(getClientErrorMessage(e, getLangText(LANG_KEYS.TERM_SESSION_SAVE_ERROR, lang)));
    } finally {
      addingRef.current[scope] = false;
      setAdding(false);
    }
  };
  return (
    <Box sx={{ height: '100%', overflowY: 'auto', maxWidth: 1100, mx: 'auto', p: { xs: 2, sm: 3 } }}>
      <Typography variant="h5" sx={{ mb: 0.5 }}>
        {getLangText(LANG_KEYS.TERM_SESSION_TITLE, lang)}
      </Typography>
      <Typography color="text.secondary" sx={{ mb: 2 }}>
        {getLangText(LANG_KEYS.TERM_SESSION_INTRO, lang)}
      </Typography>
      {error ? (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      ) : null}
      <Accordion defaultExpanded={false} disableGutters>
        <AccordionSummary>
          <Typography fontWeight={700}>
            {formatLang(LANG_KEYS.TERM_SESSION_CHARACTER_COUNT, { count: characterTerms.length }, lang)}
          </Typography>
        </AccordionSummary>
        <AccordionDetails>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            {getLangText(LANG_KEYS.TERM_SESSION_CHARACTER_INFO, lang)}{' '}
            {canEditCharacterTerms
              ? getLangText(LANG_KEYS.TERM_SESSION_OWNER_EDIT, lang)
              : getLangText(LANG_KEYS.TERM_SESSION_READ_ONLY, lang)}
          </Typography>
          <TermRows
            terms={characterTerms}
            editable={canEditCharacterTerms}
            onSave={(term, draft) =>
              term.type === 'character'
                ? onSaveCharacterTerm({ ...term, ...draft })
                : onSaveCharacterTerm({ characterId, koreanTerm: draft.koreanTerm, initialTerm: draft.englishTerm })
            }
            onDelete={deleteAffordable.offered ? (term) => openDelete(term, 'character') : undefined}
          />
          {canEditCharacterTerms ? (
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: 'auto minmax(0, 1fr) auto',
                gap: 1,
                mt: 2,
                p: 1.5,
                border: 1,
                borderColor: 'divider',
                borderRadius: 1,
              }}
            >
              <Typography variant="body2" color="text.secondary" sx={{ alignSelf: 'center' }}>
                {getLangText(LANG_KEYS.TERM_SESSION_SOURCE, lang)}
              </Typography>
              <TextField
                size="small"
                inputProps={{ 'aria-label': getLangText(LANG_KEYS.TERM_SESSION_SOURCE, lang) }}
                value={newCharacter.koreanTerm}
                onChange={(e) => setNewCharacter({ ...newCharacter, koreanTerm: e.target.value })}
                disabled={addingCharacter}
                fullWidth
              />
              <Box sx={{ gridColumn: 1, gridRow: 2 }}>
                <Typography variant="body2" color="text.secondary" sx={{ alignSelf: 'center' }}>
                  {getLangText(LANG_KEYS.TERM_SESSION_ENGLISH, lang)}
                </Typography>
              </Box>
              <TextField
                size="small"
                inputProps={{ 'aria-label': getLangText(LANG_KEYS.TERM_SESSION_ENGLISH, lang) }}
                value={newCharacter.englishTerm}
                onChange={(e) => setNewCharacter({ ...newCharacter, englishTerm: e.target.value })}
                disabled={addingCharacter}
                fullWidth
                sx={{ gridColumn: 2, gridRow: 2 }}
              />
              <GlassButton
                colorVariant="silver"
                onClick={() => void save('character')}
                disabled={addingCharacter || !newCharacter.koreanTerm.trim() || !newCharacter.englishTerm.trim()}
                sx={{ minWidth: 56, px: 1, height: '100%', gridColumn: 3, gridRow: '1 / span 2' }}
              >
                {addingCharacter
                  ? getLangText(LANG_KEYS.TERM_SESSION_SAVING, lang)
                  : getLangText(LANG_KEYS.TERM_SESSION_ADD, lang)}
              </GlassButton>
            </Box>
          ) : null}
        </AccordionDetails>
      </Accordion>
      <Divider sx={{ my: 2 }} />
      <Accordion defaultExpanded disableGutters>
        <AccordionSummary>
          <Typography fontWeight={700}>
            {formatLang(LANG_KEYS.TERM_SESSION_SESSION_COUNT, { count: sessionTerms.length }, lang)}
          </Typography>
        </AccordionSummary>
        <AccordionDetails>
          <TermRows
            terms={sessionTerms}
            editable
            onSave={(term, draft) =>
              'sessionId' in term
                ? onSaveSessionTerm({ ...term, ...draft })
                : onSaveSessionTerm({ sessionId, koreanTerm: draft.koreanTerm, initialTerm: draft.englishTerm })
            }
            onDelete={deleteAffordable.offered ? (term) => openDelete(term, 'session') : undefined}
          />
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: 'auto minmax(0, 1fr) auto',
              gap: 1,
              mt: 2,
              p: 1.5,
              border: 1,
              borderColor: 'divider',
              borderRadius: 1,
            }}
          >
            <Typography variant="body2" color="text.secondary" sx={{ alignSelf: 'center' }}>
              {getLangText(LANG_KEYS.TERM_SESSION_SOURCE, lang)}
            </Typography>
            <TextField
              size="small"
              inputProps={{ 'aria-label': getLangText(LANG_KEYS.TERM_SESSION_SOURCE, lang) }}
              value={newSession.koreanTerm}
              onChange={(e) => setNewSession({ ...newSession, koreanTerm: e.target.value })}
              disabled={addingSession}
              fullWidth
            />
            <Box sx={{ gridColumn: 1, gridRow: 2 }}>
              <Typography variant="body2" color="text.secondary" sx={{ alignSelf: 'center' }}>
                {getLangText(LANG_KEYS.TERM_SESSION_ENGLISH, lang)}
              </Typography>
            </Box>
            <TextField
              size="small"
              inputProps={{ 'aria-label': getLangText(LANG_KEYS.TERM_SESSION_ENGLISH, lang) }}
              value={newSession.englishTerm}
              onChange={(e) => setNewSession({ ...newSession, englishTerm: e.target.value })}
              disabled={addingSession}
              fullWidth
              sx={{ gridColumn: 2, gridRow: 2 }}
            />
            <GlassButton
              colorVariant="silver"
              onClick={() => void save('session')}
              disabled={addingSession || !newSession.koreanTerm.trim() || !newSession.englishTerm.trim()}
              sx={{ minWidth: 56, px: 1, height: '100%', gridColumn: 3, gridRow: '1 / span 2' }}
            >
              {addingSession
                ? getLangText(LANG_KEYS.TERM_SESSION_SAVING, lang)
                : getLangText(LANG_KEYS.TERM_SESSION_ADD, lang)}
            </GlassButton>
          </Box>
        </AccordionDetails>
      </Accordion>
      {onPreviewTermChange && onApplyTermChange && deleteTarget ? (
        <TermDeleteDialog
          target={deleteTarget}
          onClose={() => setDeleteTarget(undefined)}
          onPreview={onPreviewTermChange}
          onApply={onApplyTermChange}
          onApplied={onCharacterTermsChanged}
        />
      ) : null}
    </Box>
  );
};
