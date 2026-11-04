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
import { FC, useState } from 'react';
import type {
  ApplyTermChangeRequest,
  CharacterTermInfo,
  SessionTermInfo,
  TermChangeApplyResult,
  TermChangePreview,
  TermChangeRequest,
} from '@rita-berenice/shared/domain';
import { GlassButton, GlassPaper } from '../../layout/component/glass/index.js';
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
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saving, setSaving] = useState<string>();
  const update = (term: CharacterTermInfo | SessionTermInfo, value: Partial<Draft>) =>
    setDrafts((current) => {
      const previous = current[term.termId] ?? { koreanTerm: term.koreanTerm, englishTerm: term.englishTerm };
      return { ...current, [term.termId]: { ...previous, ...value } };
    });
  return (
    <Stack spacing={1}>
      {terms.length > 0 ? (
        <Stack direction="row" spacing={1} sx={{ display: { xs: 'none', sm: 'flex' }, px: 1, color: 'text.secondary' }}>
          <Typography variant="caption" sx={{ flex: 1 }}>
            한국어 고유명사
          </Typography>
          <Typography variant="caption" sx={{ flex: 1 }}>
            영문 표기
          </Typography>
          {editable || onDelete ? <Box sx={{ width: onDelete ? 148 : 76 }} /> : null}
        </Stack>
      ) : null}
      {terms.map((term) => {
        const draft = drafts[term.termId] ?? { koreanTerm: term.koreanTerm, englishTerm: term.englishTerm };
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
              <Typography variant="body2" color="text.secondary">
                원어
              </Typography>
              <TextField
                size="small"
                inputProps={{ 'aria-label': '원어' }}
                value={draft.koreanTerm}
                disabled={!editable || Boolean(saving)}
                onChange={(e) => update(term, { koreanTerm: e.target.value })}
                fullWidth
              />
              <Box sx={{ gridColumn: 1, gridRow: 2 }}>
                <Typography variant="body2" color="text.secondary">
                  영문
                </Typography>
              </Box>
              <TextField
                size="small"
                inputProps={{ 'aria-label': '영문' }}
                value={draft.englishTerm}
                disabled={!editable || Boolean(saving)}
                onChange={(e) => update(term, { englishTerm: e.target.value })}
                fullWidth
                sx={{ gridColumn: 2, gridRow: 2 }}
              />
              {editable || onDelete ? (
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ gridColumn: 3, gridRow: '1 / span 2', alignItems: 'stretch' }}
                >
                  {editable ? (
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
                        } finally {
                          setSaving(undefined);
                        }
                      }}
                    >
                      저장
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
                      aria-label={`${term.koreanTerm} 매핑 삭제`}
                      title="이 매핑을 삭제합니다. 대화 원문과 임포트된 요약은 그대로 보존됩니다."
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
                      삭제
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
  const [newSession, setNewSession] = useState<Draft>({ koreanTerm: '', englishTerm: '' });
  const [newCharacter, setNewCharacter] = useState<Draft>({ koreanTerm: '', englishTerm: '' });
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
    try {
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
      setError(e instanceof Error ? e.message : '고유명사를 저장하지 못했습니다.');
    }
  };
  return (
    <Box sx={{ height: '100%', overflowY: 'auto', maxWidth: 1100, mx: 'auto', p: { xs: 2, sm: 3 } }}>
      <Typography variant="h5" sx={{ mb: 0.5 }}>
        고유명사
      </Typography>
      <Typography color="text.secondary" sx={{ mb: 2 }}>
        등장하는 고유명사의 공식 영어 표기를 지정할 수 있습니다.
      </Typography>
      {error ? (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      ) : null}
      <Accordion defaultExpanded={false} disableGutters>
        <AccordionSummary>
          <Typography fontWeight={700}>캐릭터 고유명사 ({characterTerms.length})</Typography>
        </AccordionSummary>
        <AccordionDetails>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            캐릭터 전체에 적용되는 기본 표기입니다.{' '}
            {canEditCharacterTerms ? '캐릭터 제작자만 편집할 수 있습니다.' : '읽기 전용입니다.'}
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
                원어
              </Typography>
              <TextField
                size="small"
                inputProps={{ 'aria-label': '원어' }}
                value={newCharacter.koreanTerm}
                onChange={(e) => setNewCharacter({ ...newCharacter, koreanTerm: e.target.value })}
                fullWidth
              />
              <Box sx={{ gridColumn: 1, gridRow: 2 }}>
                <Typography variant="body2" color="text.secondary" sx={{ alignSelf: 'center' }}>
                  영문
                </Typography>
              </Box>
              <TextField
                size="small"
                inputProps={{ 'aria-label': '영문' }}
                value={newCharacter.englishTerm}
                onChange={(e) => setNewCharacter({ ...newCharacter, englishTerm: e.target.value })}
                fullWidth
                sx={{ gridColumn: 2, gridRow: 2 }}
              />
              <GlassButton
                colorVariant="silver"
                onClick={() => void save('character')}
                sx={{ minWidth: 56, px: 1, height: '100%', gridColumn: 3, gridRow: '1 / span 2' }}
              >
                추가
              </GlassButton>
            </Box>
          ) : null}
        </AccordionDetails>
      </Accordion>
      <Divider sx={{ my: 2 }} />
      <Accordion defaultExpanded disableGutters>
        <AccordionSummary>
          <Typography fontWeight={700}>세션 고유명사 ({sessionTerms.length})</Typography>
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
              원어
            </Typography>
            <TextField
              size="small"
              inputProps={{ 'aria-label': '원어' }}
              value={newSession.koreanTerm}
              onChange={(e) => setNewSession({ ...newSession, koreanTerm: e.target.value })}
              fullWidth
            />
            <Box sx={{ gridColumn: 1, gridRow: 2 }}>
              <Typography variant="body2" color="text.secondary" sx={{ alignSelf: 'center' }}>
                영문
              </Typography>
            </Box>
            <TextField
              size="small"
              inputProps={{ 'aria-label': '영문' }}
              value={newSession.englishTerm}
              onChange={(e) => setNewSession({ ...newSession, englishTerm: e.target.value })}
              fullWidth
              sx={{ gridColumn: 2, gridRow: 2 }}
            />
            <GlassButton
              colorVariant="silver"
              onClick={() => void save('session')}
              sx={{ minWidth: 56, px: 1, height: '100%', gridColumn: 3, gridRow: '1 / span 2' }}
            >
              추가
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
