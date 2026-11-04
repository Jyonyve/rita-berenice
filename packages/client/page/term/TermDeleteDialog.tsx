import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Checkbox,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Stack,
  Typography,
} from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LANG_KEYS, type LangCode } from '@rita-berenice/shared/config';
import type {
  ApplyTermChangeRequest,
  TermChangeApplyResult,
  TermChangePreview,
  TermChangeRequest,
} from '@rita-berenice/shared/domain';

import { GlassButton } from '../../layout/component/glass/index.js';
import { useLanguage } from '../../provider/LanguageProvider.jsx';
import { mobileVisualViewportDialogSx } from '../../style/mobileDialogStyles.js';
import { getClientErrorMessage } from '../../util/clientApiHelpers.js';
import { formatLang, getLangText } from '../../util/translateUtils.js';
import {
  buildDeleteApplyRequest,
  buildDeleteAssurances,
  buildDeletePreviewRequest,
  buildDeleteRefusal,
  buildDeleteReview,
  deleteConfirmHeadline,
  deleteDecision,
  deleteDialogConfirmation,
  deletePhase,
  shouldAutoPreviewDelete,
  shouldAutoReplanStale,
  type TermDeleteAssurances,
  type TermDeleteDecision,
  type TermDeletePhase,
  type TermDeleteRefusal,
  type TermDeleteReview,
  type TermDeleteTarget,
} from './termDeleteView.js';
import { serverNoticeRawLabel, type ServerNoticePresentation } from './termDeleteCopy.js';
import { TermDeleteRequestCoordinator } from './termDeleteRequestCoordinator.js';

/**
 * Ids for the elements a screen reader is told about.
 *
 * Stable module-level constants rather than `useId` values because each one describes exactly one element
 * per mounted dialog and its id is only ever read by a sibling that is rendered unconditionally — the
 * Apply button's disabled reason, and the headline a busy dialog's status replaces.
 */
const APPLY_REASON_ID = 'term-delete-apply-reason';
const HEADLINE_ID = 'term-delete-headline';

/**
 * One server line, ready to render.
 *
 * `covered` renders nothing at all, and that is the point: it is a server paragraph this screen already
 * restates from the plan's own numbers in the collapsed details, so drawing it as well would state one fact
 * twice in two languages. `raw` renders the line verbatim under a label that says it is untranslated,
 * because this screen may not paraphrase a reason it does not model.
 */
function ServerNotice({ notice, lang }: { notice: ServerNoticePresentation; lang: 'kor' | 'eng' }) {
  if (notice.kind === 'covered') return null;
  if (notice.kind === 'korean') {
    return (
      <Typography variant="body2" component="p">
        {notice.text}
      </Typography>
    );
  }
  return (
    <Typography variant="body2" component="p">
      {serverNoticeRawLabel(lang)}: {notice.text}
    </Typography>
  );
}

/**
 * Confirmation for deleting one canonical term.
 *
 * One question, asked immediately: opening this dialog requests the read-only preview, so a reviewer never
 * has to press a "preview" button before they can see what they are agreeing to. The dialog then shows two
 * assurances and, when it has to, one question. Everything exact — the affected scopes, the index counts, the
 * paid-call notice, the kinds nobody queried, the server's verbatim lines — sits behind a collapsed
 * `영향 자세히 보기`, because a person deciding whether to delete a word does not need a `planId` to do it
 * and a `planId` on screen teaches them that the words matter more than the decision.
 *
 * Progressive disclosure must not become concealment, so three things stay in the *default* view no matter
 * how technical they are: a refusal, the reason for that refusal, and the reason the destructive button is
 * unavailable. The safety information itself has not been softened or dropped — the retained-prose and
 * rebuild wording below is unchanged and still says what it always said.
 *
 * Nothing here decides that a delete is acceptable. The server's plan says what will happen and the reviewer
 * says yes to that, under a `planId` the server refuses if anything moved underneath it.
 *
 * Every string comes from the shared catalog via `lang`, so this dialog follows the same language as the
 * Term Manager around it and a translation can never become a screen-local string map.
 *
 * Mounted only while a row is selected. Unmounting is what makes each open a genuinely fresh review: a
 * retained acknowledgement would assert a judgement about a different term, and a retained plan would offer
 * a destructive button over something nobody read.
 */
export function TermDeleteDialog({
  target,
  onClose,
  onPreview,
  onApply,
  onApplied,
}: {
  target: TermDeleteTarget;
  onClose: () => void;
  onPreview: (request: TermChangeRequest) => Promise<TermChangePreview>;
  onApply: (request: ApplyTermChangeRequest) => Promise<TermChangeApplyResult>;
  /**
   * Called once the delete has committed.
   *
   * Optional because the React Query layer already invalidates both term lists on a successful apply;
   * this is only for a host that refetches explicitly as well.
   */
  onApplied?: () => void;
}) {
  const { lang } = useLanguage();
  const [preview, setPreview] = useState<TermChangePreview>();
  const [ordinaryNounAcknowledged, setOrdinaryNounAcknowledged] = useState(false);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  /**
   * A failed *check*, kept apart from a failed *delete* on purpose.
   *
   * They lead to different screens: a failed check has no plan to describe, so the reviewer is offered a
   * retry and a cancel; a failed delete dropped its plan — the server refused that `planId`, so what was on
   * screen is no longer something to retry against — so the reviewer is told to look again. One shared
   * `failure` string would render the wrong recovery for whichever happened last.
   */
  const [previewFailure, setPreviewFailure] = useState<string>();
  const [applyFailure, setApplyFailure] = useState<string>();
  const [outcome, setOutcome] = useState<string>();
  const outcomeRef = useRef<string>(undefined);
  /**
   * Whether a stale plan has already been re-planned once for the current request.
   *
   * The automatic re-plan is a loop guard, not a decision: a server that keeps returning a plan that does not
   * match the request must surface as a failure the reviewer can see and act on, not as an endless spinner.
   * Reset whenever the request itself changes (the acknowledgement is inside the plan digest), so a genuine
   * second staleness gets a fresh automatic attempt.
   */
  const staleReplanned = useRef(false);
  // Keep the async fences in the same primitive exercised by the race-regression tests. In particular,
  // apply cleanup has its own fence, so a catch-triggered preview cannot leave the dialog busy forever.
  const requests = useRef(new TermDeleteRequestCoordinator());
  useEffect(() => {
    requests.current.mount();
    return () => requests.current.unmount();
  }, []);

  const request = useMemo(
    () => buildDeletePreviewRequest(target.characterId, target.koreanTerm, ordinaryNounAcknowledged),
    [target, ordinaryNounAcknowledged],
  );
  const confirmation = useMemo(
    () => deleteDialogConfirmation(preview, ordinaryNounAcknowledged),
    [preview, ordinaryNounAcknowledged],
  );
  const decision = deleteDecision(preview, request, confirmation, lang);
  const review = preview ? buildDeleteReview(preview, lang) : undefined;
  const assurances = preview ? buildDeleteAssurances(preview, lang) : undefined;
  const refusal = buildDeleteRefusal(preview, lang);

  const busy = outcome == undefined && (isPreviewing || isApplying);
  const phase = outcome == undefined ? deletePhase(preview, isPreviewing) : 'ready';

  // Tested on the *joined* spelling rather than the array's length: a row whose only stored spelling is an
  // empty string joins to '', which rendered as "currently stored as " with nothing after it.
  const storedSpellingClause = (() => {
    const spellings = target.storedSpellings
      .map((spelling) => spelling.trim())
      .filter((spelling) => spelling.length > 0)
      .join(', ');
    return spellings.length > 0
      ? formatLang(LANG_KEYS.TERM_DELETE_STORED_SPELLING, { spelling: spellings }, lang)
      : formatLang(LANG_KEYS.TERM_DELETE_NO_STORED_SPELLING, undefined, lang);
  })();

  const runPreview = useCallback(
    async (acknowledged: boolean) => {
      if (outcomeRef.current != undefined) return;
      const generation = requests.current.begin('preview');
      if (generation === 0) return;
      setIsPreviewing(true);
      setPreviewFailure(undefined);
      try {
        const nextPreview = await onPreview(
          buildDeletePreviewRequest(target.characterId, target.koreanTerm, acknowledged),
        );
        if (!requests.current.current('preview', generation) || outcomeRef.current != undefined) return;
        setPreview(nextPreview);
      } catch (error) {
        if (!requests.current.current('preview', generation) || outcomeRef.current != undefined) return;
        // No plan means no confirmation to give: the dialog drops whatever was on screen rather than leaving
        // a stale one beside the error, because a reviewer who retries must be answering the *current* plan.
        setPreview(undefined);
        setPreviewFailure(getClientErrorMessage(error, ''));
      } finally {
        if (requests.current.current('preview', generation) && outcomeRef.current == undefined) setIsPreviewing(false);
      }
    },
    [onPreview, target.characterId, target.koreanTerm],
  );

  // Opening the dialog *is* the request for the preview. This is the same `canPlanDelete` gate the deleted
  // "preview" button used to carry, so a target with nothing to plan against still makes no call rather than
  // making one the contract refuses.
  useEffect(() => {
    if (outcomeRef.current != undefined || !shouldAutoPreviewDelete(target)) return;
    void runPreview(false);
  }, [runPreview, target]);

  // A stale plan is never applied, and it is re-planned automatically while that is safe: the request is
  // read-only, so re-asking costs nothing and puts the current plan back on screen before the destructive
  // button can become available again. `staleReplanned` bounds it to one attempt per request.
  useEffect(() => {
    if (
      outcomeRef.current != undefined ||
      !shouldAutoReplanStale({ stale: decision.stale, busy, alreadyReplanned: staleReplanned.current })
    )
      return;
    staleReplanned.current = true;
    void runPreview(ordinaryNounAcknowledged);
  }, [busy, decision.stale, ordinaryNounAcknowledged, runPreview]);

  const runApply = async () => {
    const applyRequest = buildDeleteApplyRequest(preview, request, confirmation.reviewed);
    if (!applyRequest) return;
    const applyId = requests.current.begin('apply');
    if (applyId === 0) return;
    setIsApplying(true);
    setApplyFailure(undefined);
    try {
      await onApply(applyRequest);
      if (!requests.current.completeApply(applyId)) return;
      outcomeRef.current = formatLang(LANG_KEYS.TERM_DELETE_APPLIED, undefined, lang);
      setIsApplying(false);
      setIsPreviewing(false);
      setPreviewFailure(undefined);
      setApplyFailure(undefined);
      setOutcome(outcomeRef.current);
      setPreview(undefined);
      onApplied?.();
    } catch (error) {
      if (!requests.current.applyCurrent(applyId)) return;
      // The plan is dropped rather than kept: the server refused this plan, so whatever is on screen is
      // no longer something to retry against. Re-planning is the only honest way forward, and it is also
      // the only way to pick up a plan that went stale while the reviewer was reading it — so a fresh
      // read-only preview is requested here rather than making the reviewer ask for one.
      setPreview(undefined);
      setApplyFailure(getClientErrorMessage(error, ''));
      void runPreview(ordinaryNounAcknowledged);
    } finally {
      // Preview re-planning intentionally advances requestGeneration. Cleanup belongs to the apply
      // operation, so it must not depend on the preview generation created by the catch path.
      if (requests.current.applyCurrent(applyId)) setIsApplying(false);
    }
  };

  const handleClose = () => {
    requests.current.invalidate();
    onClose();
  };

  // A refusal is never hidden behind the collapsed section: the short headline and every reason the server
  // gave sit in the default view, and only the verbatim `raw` lines the screen cannot translate are left to
  // the details — where they are still shown, never dropped.
  return (
    <Dialog open onClose={busy ? undefined : handleClose} fullWidth maxWidth="sm" sx={mobileVisualViewportDialogSx}>
      <TermDeleteDialogView
        lang={lang}
        target={target}
        phase={phase}
        busy={busy}
        isApplying={isApplying}
        decision={decision}
        review={review}
        assurances={assurances}
        refusal={refusal}
        ordinaryNounAcknowledged={ordinaryNounAcknowledged}
        previewFailure={previewFailure}
        applyFailure={applyFailure}
        outcome={outcome}
        storedSpellingClause={storedSpellingClause}
        onClose={handleClose}
        onRetryPreview={() => void runPreview(ordinaryNounAcknowledged)}
        onAcknowledgeChange={(acknowledged) => {
          // Ticking changes what the plan is allowed to do, so the plan on screen stops describing this
          // request and must be re-planned rather than reused. `confirmNotAProperNoun` is inside the plan
          // digest, so the server would refuse the old plan anyway.
          setOrdinaryNounAcknowledged(acknowledged);
          setPreview(undefined);
          staleReplanned.current = false;
          void runPreview(acknowledged);
        }}
        onApply={() => void runApply()}
      />
    </Dialog>
  );
}

/**
 * Everything the dialog draws, as a function of already-decided state.
 *
 * Split from the container for one reason: every state of this flow — checking, ready, acknowledgement,
 * blocked, stale, apply failure — is reachable only after a promise settles, so a component that owns the
 * promises cannot be rendered for any of them without a browser and an event loop. This one takes the decided
 * values as props, which is what makes each state renderable on its own and therefore reviewable as a screen
 * rather than as a bag of string assertions. It decides nothing: the phase, the fences, the assurances, the
 * refusal and the details all arrive already computed by `termDeleteView`.
 */
export function TermDeleteDialogView({
  lang,
  target,
  phase,
  busy,
  isApplying,
  decision,
  review,
  assurances,
  refusal,
  ordinaryNounAcknowledged,
  previewFailure,
  applyFailure,
  outcome,
  storedSpellingClause,
  onClose,
  onRetryPreview,
  onAcknowledgeChange,
  onApply,
}: {
  lang: LangCode;
  target: TermDeleteTarget;
  phase: TermDeletePhase;
  busy: boolean;
  isApplying: boolean;
  decision: TermDeleteDecision;
  review?: TermDeleteReview;
  assurances?: TermDeleteAssurances;
  refusal?: TermDeleteRefusal;
  ordinaryNounAcknowledged: boolean;
  previewFailure?: string;
  applyFailure?: string;
  outcome?: string;
  storedSpellingClause: string;
  onClose: () => void;
  onRetryPreview: () => void;
  onAcknowledgeChange: (acknowledged: boolean) => void;
  onApply: () => void;
}) {
  const refusalDetails = refusal?.reasons.filter((notice) => notice.kind === 'raw') ?? [];

  return (
    <>
      <DialogTitle>{getLangText(LANG_KEYS.TERM_DELETE_TITLE, lang)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {/* The term is its own line rather than part of the question: a Korean particle would have to
              agree with the term's last syllable, so any question naming the term is wrong for most of them. */}
          <Stack spacing={0.5}>
            <Typography variant="subtitle1" component="p">
              {target.koreanTerm}
            </Typography>
            <Typography id={HEADLINE_ID} variant="h6" component="h2">
              {deleteConfirmHeadline(lang)}
            </Typography>
          </Stack>

          {/* `aria-live` is what announces the change of state to a screen reader when the automatic request
              resolves, since nothing moves focus and the headline's text stays the same across both phases. */}
          <Box role="status" aria-live="polite" sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
            {phase === 'checking' ? (
              <>
                <CircularProgress size={18} />
                <Typography variant="body2">
                  {formatLang(LANG_KEYS.TERM_DELETE_PREVIEWING_STATUS, undefined, lang)}
                </Typography>
              </>
            ) : null}
          </Box>

          {previewFailure ? (
            <Alert severity="error">
              <Typography variant="body2">
                {formatLang(LANG_KEYS.TERM_DELETE_PREVIEW_FAILED_HEADLINE, undefined, lang)}
              </Typography>
              <Box sx={{ mt: 1 }}>
                <GlassButton size="small" colorVariant="silver" disabled={busy} onClick={onRetryPreview}>
                  {getLangText(LANG_KEYS.RETRY, lang)}
                </GlassButton>
              </Box>
            </Alert>
          ) : null}

          {applyFailure ? (
            <Alert severity="error">
              <Typography variant="body2">
                {formatLang(LANG_KEYS.TERM_DELETE_APPLY_FAILED_HEADLINE, undefined, lang)}
              </Typography>
            </Alert>
          ) : null}

          {decision.stale ? (
            <Alert severity="warning">
              <Typography variant="body2">
                {formatLang(LANG_KEYS.TERM_DELETE_STALE_HEADLINE, undefined, lang)}
              </Typography>
              <Box sx={{ mt: 1 }}>
                <GlassButton size="small" colorVariant="silver" disabled={busy} onClick={onRetryPreview}>
                  {formatLang(LANG_KEYS.TERM_DELETE_RECHECK_BUTTON, undefined, lang)}
                </GlassButton>
              </Box>
            </Alert>
          ) : null}

          {refusal ? (
            <Alert severity="error">
              <Typography variant="body2" component="p">
                {refusal.headline}
              </Typography>
              {refusal.reasons
                .filter((notice) => notice.kind !== 'raw')
                .map((notice, index) => (
                  <ServerNotice key={`${notice.kind}-${index}`} notice={notice} lang={lang} />
                ))}
            </Alert>
          ) : null}

          {assurances ? (
            <Box component="ul" sx={{ pl: 2, m: 0 }}>
              {assurances.lines.map((line) => (
                <li key={line}>
                  <Typography variant="body2">{line}</Typography>
                </li>
              ))}
            </Box>
          ) : null}

          {decision.requiresOrdinaryNounAcknowledgement ? (
            <FormControlLabel
              control={
                <Checkbox
                  checked={ordinaryNounAcknowledged}
                  disabled={busy}
                  onChange={(event) => onAcknowledgeChange(event.target.checked)}
                />
              }
              label={formatLang(LANG_KEYS.TERM_DELETE_ORDINARY_NOUN_ACK, undefined, lang)}
            />
          ) : null}

          {review ? (
            <Accordion disableGutters>
              <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                <Typography variant="body2">
                  {formatLang(LANG_KEYS.TERM_DELETE_DETAILS_TOGGLE, undefined, lang)}
                </Typography>
              </AccordionSummary>
              <AccordionDetails>
                <Stack spacing={2}>
                  {/* Which row was clicked, for a reviewer matching this against the list behind the dialog. */}
                  <Typography variant="body2" color="text.secondary">
                    {target.koreanTerm} — {storedSpellingClause}
                    {target.scopeType === 'session'
                      ? formatLang(LANG_KEYS.TERM_DELETE_SESSION_SCOPE_NOTE, undefined, lang)
                      : ''}
                  </Typography>

                  <Typography variant="body2" color="text.secondary">
                    {formatLang(LANG_KEYS.TERM_DELETE_SAFETY_NOTICE, undefined, lang)}
                  </Typography>

                  <Box>
                    <Typography variant="subtitle2">
                      {formatLang(LANG_KEYS.TERM_DELETE_REMOVED_HEADING, undefined, lang)}
                    </Typography>
                    {review.removedMappings.length > 0 ? (
                      <Box component="ul" sx={{ pl: 2, m: 0 }}>
                        {review.removedMappings.map((line) => (
                          <li key={line}>
                            <Typography variant="body2">{line}</Typography>
                          </li>
                        ))}
                      </Box>
                    ) : (
                      <Typography variant="body2" color="text.secondary">
                        {formatLang(LANG_KEYS.TERM_DELETE_REMOVED_ROW_EMPTY, undefined, lang)}
                      </Typography>
                    )}
                    <Typography variant="caption" color="text.secondary">
                      {formatLang(LANG_KEYS.TERM_DELETE_REMOVED_SCOPE_NOTE, undefined, lang)}
                    </Typography>
                  </Box>

                  <Box>
                    <Typography variant="subtitle2">
                      {formatLang(LANG_KEYS.TERM_DELETE_RETAINED_HEADING, undefined, lang)}
                    </Typography>
                    {review.retainedProse.map((line) => (
                      <Typography key={line} variant="body2">
                        {line}
                      </Typography>
                    ))}
                  </Box>

                  <Box>
                    <Typography variant="subtitle2">
                      {formatLang(LANG_KEYS.TERM_DELETE_SEARCH_INDEX_HEADING, undefined, lang)}
                    </Typography>
                    {review.derivedArtifacts.map((line) => (
                      <Typography key={line} variant="body2">
                        {line}
                      </Typography>
                    ))}
                  </Box>

                  {review.paidWork ? <Alert severity="warning">{review.paidWork}</Alert> : null}

                  {review.warnings.length > 0 ? (
                    <Box>
                      <Typography variant="subtitle2" color="text.secondary">
                        {formatLang(LANG_KEYS.TERM_DELETE_PLAN_NOTICES_HEADING, undefined, lang)}
                      </Typography>
                      {review.warnings.map((notice, index) => (
                        <ServerNotice key={notice.kind === 'raw' ? notice.text : index} notice={notice} lang={lang} />
                      ))}
                    </Box>
                  ) : null}

                  {refusalDetails.length > 0 ? (
                    <Box>
                      <Typography variant="subtitle2" color="text.secondary">
                        {formatLang(LANG_KEYS.TERM_DELETE_PLAN_NOTICES_HEADING, undefined, lang)}
                      </Typography>
                      {refusalDetails.map((notice) => (
                        <ServerNotice key={notice.text} notice={notice} lang={lang} />
                      ))}
                    </Box>
                  ) : null}
                </Stack>
              </AccordionDetails>
            </Accordion>
          ) : null}

          {outcome ? <Alert severity="success">{outcome}</Alert> : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <GlassButton onClick={onClose} disabled={busy}>
          {getLangText(outcome ? LANG_KEYS.TERM_DELETE_CLOSE_BUTTON : LANG_KEYS.CANCEL, lang)}
        </GlassButton>
        {!outcome ? (
          <GlassButton
            colorVariant="error"
            disabled={!decision.canApply || busy}
            aria-busy={isApplying}
            // The reason is rendered below this button, and a disabled button is not focusable, so a screen
            // reader user would otherwise have no way to reach the explanation for the control they just
            // found unavailable. `aria-describedby` attaches it to the button itself; the visible text stays
            // visible, and the dialog's focus trap and semantics are untouched.
            aria-describedby={decision.reason ? APPLY_REASON_ID : undefined}
            onClick={onApply}
          >
            {isApplying
              ? formatLang(LANG_KEYS.TERM_DELETE_APPLYING_BUTTON, undefined, lang)
              : formatLang(LANG_KEYS.TERM_DELETE_DESTRUCTIVE_BUTTON, undefined, lang)}
          </GlassButton>
        ) : null}
        {!outcome && decision.reason ? (
          <Typography id={APPLY_REASON_ID} variant="caption" color="text.secondary" sx={{ width: '100%' }}>
            {decision.reason}
          </Typography>
        ) : null}
      </DialogActions>
    </>
  );
}
