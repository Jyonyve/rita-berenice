import React, { useMemo, useState } from 'react';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { useLanguage } from '../../provider/LanguageProvider.js';
import { getClientErrorMessage } from '../../util/clientApiHelpers.js';
import { formatLang, getLangText } from '../../util/translateUtils.js';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Container,
  Divider,
  FormControlLabel,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import type {
  CharacterTermAudit,
  TermChangeApplyResult,
  TermChangeOperation,
  TermChangePreview,
} from '@rita-berenice/shared/domain';
import { ApiError } from '@rita-berenice/shared/domain';

import { GlassPaper } from '../../layout/component/glass/index.js';
import {
  applyAvailability,
  buildApplyRequest,
  buildTermChangeRequest,
  canPreview,
  emptyTermChangeForm,
  matchesRequest,
  summarizeApplyResult,
  summarizePreview,
  termChangeFormProblems,
  type TermChangeFormValues,
  type TermPreviewRow,
} from './termPreviewView.js';

/**
 * What each operation means to the reviewer.
 *
 * The screen has to offer all four, because a character whose generated data names a proper noun it
 * has no canonical row for cannot be fixed at all through a correct-only form: the audit reports the
 * variant, and there is nowhere to register the right spelling. `create` is the missing capability,
 * and it is an upsert, so it also covers correcting an existing row.
 */

interface TermManagerPageProps {
  characterId: string;
  characterName: string;
  inventory: CharacterTermAudit;
  onPreview: (request: ReturnType<typeof buildTermChangeRequest>) => Promise<TermChangePreview>;
  onApply: (request: NonNullable<ReturnType<typeof buildApplyRequest>>) => Promise<TermChangeApplyResult>;
  isPreviewing: boolean;
  isApplying: boolean;
  onInventoryRefresh: () => void;
}

const GroupSection: React.FC<{ title: string; rows: TermPreviewRow[]; muted?: boolean }> = ({ title, rows, muted }) => {
  const { lang } = useLanguage();
  return (
    <Box sx={{ mt: 2 }}>
      <Typography variant="subtitle1">{title}</Typography>
      {rows.map((row) => (
        <GlassPaper key={row.group} sx={{ mt: 1, p: 2 }}>
          <Stack spacing={1}>
            <Stack direction="row" spacing={1} alignItems="baseline" flexWrap="wrap">
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {row.title}
              </Typography>
              <Typography variant="caption" color={row.updateCount > 0 ? 'primary' : 'text.secondary'}>
                {formatLang(
                  row.updateCount === 1 ? LANG_KEYS.TERM_MANAGER_CHANGES_SINGULAR : LANG_KEYS.TERM_MANAGER_CHANGES,
                  { count: row.updateCount },
                  lang,
                )}
              </Typography>
              {row.requiresPaidReembed ? (
                <Typography variant="caption" color="warning.main">
                  {getLangText(LANG_KEYS.TERM_MANAGER_COST, lang)}
                </Typography>
              ) : null}
              {row.destructive ? (
                <Typography variant="caption" color="warning.main">
                  {getLangText(LANG_KEYS.TERM_MANAGER_REWRITE, lang)}
                </Typography>
              ) : null}
            </Stack>
            <Typography variant="body2" color="text.secondary">
              {row.description}
            </Typography>
            {row.skipReason ? (
              <Typography variant="caption" color="text.secondary">
                {row.skipReason}
              </Typography>
            ) : null}
            {row.samples.length > 0 ? (
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>{getLangText(LANG_KEYS.TERM_MANAGER_UI_17, lang)}</TableCell>
                    <TableCell>{getLangText(LANG_KEYS.TERM_MANAGER_UI_18, lang)}</TableCell>
                    <TableCell>{getLangText(LANG_KEYS.TERM_MANAGER_UI_19, lang)}</TableCell>
                    <TableCell>{getLangText(LANG_KEYS.TERM_MANAGER_UI_20, lang)}</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {row.samples.map((sample) => (
                    <TableRow key={`${row.group}-${sample.targetId}-${sample.field}`}>
                      <TableCell sx={{ fontFamily: 'monospace' }}>{sample.targetId}</TableCell>
                      <TableCell>{sample.field}</TableCell>
                      <TableCell sx={{ color: muted ? 'text.secondary' : 'text.primary' }}>{sample.before}</TableCell>
                      <TableCell sx={{ color: muted ? 'text.secondary' : 'success.main' }}>{sample.after}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : null}
          </Stack>
        </GlassPaper>
      ))}
    </Box>
  );
};

export function TermManagerPage({
  characterId,
  characterName,
  inventory,
  onPreview,
  onApply,
  isPreviewing,
  isApplying,
  onInventoryRefresh,
}: TermManagerPageProps) {
  const { lang } = useLanguage();
  const operationOptions: { value: TermChangeOperation; label: string; help: string }[] = [
    {
      value: 'correct',
      label: getLangText(LANG_KEYS.TERM_MANAGER_CORRECT_LABEL, lang),
      help: getLangText(LANG_KEYS.TERM_MANAGER_CORRECT_HELP, lang),
    },
    {
      value: 'create',
      label: getLangText(LANG_KEYS.TERM_MANAGER_CREATE_LABEL, lang),
      help: getLangText(LANG_KEYS.TERM_MANAGER_CREATE_HELP, lang),
    },
    {
      value: 'merge',
      label: getLangText(LANG_KEYS.TERM_MANAGER_MERGE_LABEL, lang),
      help: getLangText(LANG_KEYS.TERM_MANAGER_MERGE_HELP, lang),
    },
    {
      value: 'delete',
      label: getLangText(LANG_KEYS.TERM_MANAGER_DELETE_LABEL, lang),
      help: getLangText(LANG_KEYS.TERM_MANAGER_DELETE_HELP, lang),
    },
  ];

  const [form, setForm] = useState<TermChangeFormValues>(emptyTermChangeForm());
  const [plan, setPlan] = useState<TermChangePreview>();
  const [reviewed, setReviewed] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [hasRemaining, setHasRemaining] = useState(false);
  const [outcome, setOutcome] = useState<string>();

  const request = useMemo(
    () => (canPreview(characterId, form) ? buildTermChangeRequest(characterId, form) : undefined),
    [characterId, form],
  );
  const summary = plan ? summarizePreview(plan, lang) : undefined;
  const noticePhases = new Set(Array.from(summary?.deletionNotices.values() ?? [], ({ phase }) => phase));
  const availability = applyAvailability(plan, request, reviewed, lang);
  const planIsCurrent = matchesRequest(plan, request);
  const problems = termChangeFormProblems(characterId, form, lang);
  const problemFor = (field: keyof TermChangeFormValues) => problems.find((problem) => problem.field === field);
  const selectedOperation = operationOptions.find((option) => option.value === form.operation)!;
  const asksForEnglishSpelling = form.operation !== 'delete';

  // A form edit invalidates the plan on screen. Clearing it here is what stops a reviewer from
  // applying a plan that described a different correction.
  const update = <K extends keyof TermChangeFormValues>(key: K, value: TermChangeFormValues[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setPlan(undefined);
    setReviewed(false);
    setOutcome(undefined);
  };

  // Switching operation keeps the typed terms, because a reviewer who typed the Korean term and the
  // spelling has usually just decided between "correct" and "register", and retyping them is a way
  // to introduce a typo into an otherwise reviewed pair.
  const changeOperation = (operation: TermChangeOperation) => {
    setForm((current) => ({ ...emptyTermChangeForm(operation), ...pickTerms(current) }));
    setPlan(undefined);
    setReviewed(false);
    setOutcome(undefined);
    setFailure(undefined);
  };

  const pickTerms = (values: TermChangeFormValues): Partial<TermChangeFormValues> => ({
    koreanTerm: values.koreanTerm,
    canonicalEnglishTerm: values.canonicalEnglishTerm,
    duplicateKoreanTerm: values.duplicateKoreanTerm,
  });

  const runPreview = async () => {
    if (!request) return;
    setFailure(undefined);
    setOutcome(undefined);
    setReviewed(false);
    try {
      setPlan(await onPreview(request));
    } catch (error) {
      setPlan(undefined);
      setFailure(getClientErrorMessage(error, getLangText(LANG_KEYS.TERM_MANAGER_PREVIEW_ERROR, lang)));
    }
  };

  const runApply = async () => {
    const applyRequest = buildApplyRequest(plan, request, reviewed);
    if (!applyRequest) return;
    setFailure(undefined);
    try {
      const result = await onApply(applyRequest);
      setHasRemaining(result.verification.remainingStaleOccurrences > 0);
      setOutcome(summarizeApplyResult(result, lang));
      setPlan(undefined);
      setReviewed(false);
      onInventoryRefresh();
    } catch (error) {
      const message = getClientErrorMessage(error, getLangText(LANG_KEYS.TERM_MANAGER_APPLY_ERROR, lang));
      if (error instanceof ApiError && error.status === 409) {
        setPlan(undefined);
        setReviewed(false);
        setFailure(`${message}${getLangText(LANG_KEYS.TERM_MANAGER_STALE_SUFFIX, lang)}`);
      } else {
        setFailure(message);
      }
    }
  };

  return (
    <Container maxWidth="lg" sx={{ py: 3 }}>
      <Typography variant="h5">{getLangText(LANG_KEYS.TERM_MANAGER_UI_1, lang)}</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {formatLang(
          inventory.terms.length === 1 ? LANG_KEYS.TERM_MANAGER_INTRO_SINGULAR : LANG_KEYS.TERM_MANAGER_INTRO,
          { name: characterName, count: inventory.terms.length },
          lang,
        )}
      </Typography>

      <GlassPaper sx={{ p: 2 }}>
        <Typography variant="subtitle1">{getLangText(LANG_KEYS.TERM_MANAGER_UI_2, lang)}</Typography>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>{getLangText(LANG_KEYS.TERM_MANAGER_UI_3, lang)}</TableCell>
              <TableCell>{getLangText(LANG_KEYS.TERM_MANAGER_UI_4, lang)}</TableCell>
              <TableCell>{getLangText(LANG_KEYS.TERM_MANAGER_UI_5, lang)}</TableCell>
              <TableCell />
            </TableRow>
          </TableHead>
          <TableBody>
            {inventory.terms.map((term) => (
              <TableRow key={term.koreanTerm}>
                <TableCell>{term.koreanTerm}</TableCell>
                <TableCell>{term.storedSpellings.join(', ')}</TableCell>
                <TableCell>
                  {term.noncanonicalVariants.length === 0
                    ? getLangText(LANG_KEYS.TERM_MANAGER_NONE, lang)
                    : term.noncanonicalVariants.map((variant) => variant.variant).join(', ')}
                </TableCell>
                <TableCell>
                  <Button
                    size="small"
                    onClick={() => update('koreanTerm', term.koreanTerm)}
                    disabled={term.storedSpellings.length !== 1}
                    title={
                      term.storedSpellings.length === 1
                        ? getLangText(LANG_KEYS.TERM_MANAGER_LOAD, lang)
                        : getLangText(LANG_KEYS.TERM_MANAGER_MULTIPLE, lang)
                    }
                  >
                    {getLangText(LANG_KEYS.TERM_MANAGER_UI_6, lang)}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </GlassPaper>

      <Typography variant="h6" sx={{ mt: 4 }}>
        {getLangText(LANG_KEYS.TERM_MANAGER_UI_7, lang)}
      </Typography>
      <GlassPaper sx={{ p: 2, mt: 1 }}>
        <Stack spacing={2}>
          <TextField
            select
            label={getLangText(LANG_KEYS.TERM_MANAGER_UI_8, lang)}
            value={form.operation}
            onChange={(event) => changeOperation(event.target.value as TermChangeOperation)}
            size="small"
            fullWidth
            helperText={selectedOperation.help}
          >
            {operationOptions.map((option) => (
              <MenuItem key={option.value} value={option.value}>
                {option.label}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label={getLangText(LANG_KEYS.TERM_MANAGER_UI_3, lang)}
            value={form.koreanTerm}
            onChange={(event) => update('koreanTerm', event.target.value)}
            size="small"
            fullWidth
            error={Boolean(problemFor('koreanTerm'))}
            helperText={problemFor('koreanTerm')?.message}
          />
          {form.operation === 'merge' ? (
            <TextField
              label={getLangText(LANG_KEYS.TERM_MANAGER_UI_9, lang)}
              value={form.duplicateKoreanTerm}
              onChange={(event) => update('duplicateKoreanTerm', event.target.value)}
              size="small"
              fullWidth
              error={Boolean(problemFor('duplicateKoreanTerm'))}
              helperText={
                problemFor('duplicateKoreanTerm')?.message ?? getLangText(LANG_KEYS.TERM_MANAGER_MERGE_HINT, lang)
              }
            />
          ) : null}
          {asksForEnglishSpelling ? (
            <TextField
              label={getLangText(LANG_KEYS.TERM_MANAGER_UI_10, lang)}
              value={form.canonicalEnglishTerm}
              onChange={(event) => update('canonicalEnglishTerm', event.target.value)}
              size="small"
              fullWidth
              error={Boolean(problemFor('canonicalEnglishTerm'))}
              helperText={
                problemFor('canonicalEnglishTerm')?.message ??
                (form.operation === 'create'
                  ? getLangText(LANG_KEYS.TERM_MANAGER_CREATE_HINT, lang)
                  : getLangText(LANG_KEYS.TERM_MANAGER_SPELLING_HINT, lang))
              }
            />
          ) : null}
          {form.operation === 'delete' ? (
            <>
              <Alert severity="info">{getLangText(LANG_KEYS.TERM_MANAGER_DELETE_INFO, lang)}</Alert>
              <FormControlLabel
                control={
                  <Checkbox
                    checked={form.confirmNotAProperNoun}
                    onChange={(event) => update('confirmNotAProperNoun', event.target.checked)}
                  />
                }
                label={getLangText(LANG_KEYS.TERM_MANAGER_ORDINARY, lang)}
              />
              {form.confirmNotAProperNoun ? (
                <Alert severity="warning">{getLangText(LANG_KEYS.TERM_MANAGER_DELETE_WARNING, lang)}</Alert>
              ) : null}
            </>
          ) : null}
          <FormControlLabel
            control={
              <Checkbox checked={form.includeLore} onChange={(event) => update('includeLore', event.target.checked)} />
            }
            label={getLangText(LANG_KEYS.TERM_MANAGER_LORE, lang)}
          />
          <FormControlLabel
            control={
              <Checkbox
                checked={form.includeAuthoritativeSourceText}
                onChange={(event) => update('includeAuthoritativeSourceText', event.target.checked)}
              />
            }
            label={getLangText(LANG_KEYS.TERM_MANAGER_TRANSCRIPT, lang)}
          />
          <FormControlLabel
            control={
              <Checkbox
                checked={form.allowPaidReembed}
                onChange={(event) => update('allowPaidReembed', event.target.checked)}
              />
            }
            label={getLangText(LANG_KEYS.TERM_MANAGER_REEMBED, lang)}
          />
          {form.allowPaidReembed ? (
            <TextField
              label={getLangText(LANG_KEYS.TERM_MANAGER_UI_11, lang)}
              type="number"
              size="small"
              value={form.maxPaidEmbeddingCalls}
              onChange={(event) => update('maxPaidEmbeddingCalls', Number(event.target.value))}
              sx={{ maxWidth: 280 }}
            />
          ) : null}
          <TextField
            label={getLangText(LANG_KEYS.TERM_MANAGER_UI_12, lang)}
            type="number"
            size="small"
            value={form.maxFieldUpdates}
            onChange={(event) => update('maxFieldUpdates', Number(event.target.value))}
            helperText={getLangText(LANG_KEYS.TERM_MANAGER_LIMIT, lang)}
            sx={{ maxWidth: 320 }}
          />
          <Box>
            <Button variant="contained" disabled={!request || isPreviewing} onClick={() => void runPreview()}>
              {isPreviewing
                ? getLangText(LANG_KEYS.TERM_MANAGER_UI_13, lang)
                : getLangText(LANG_KEYS.TERM_MANAGER_UI_14, lang)}
            </Button>
          </Box>
        </Stack>
      </GlassPaper>

      {failure ? (
        <Alert severity="error" sx={{ mt: 2 }}>
          {failure}
        </Alert>
      ) : null}
      {outcome ? (
        <Alert severity={hasRemaining ? 'warning' : 'success'} sx={{ mt: 2 }}>
          {outcome}
        </Alert>
      ) : null}

      {plan && summary ? (
        <Box sx={{ mt: 3 }}>
          <Typography variant="h6">{summary.headline}</Typography>
          <Typography variant="caption" color="text.secondary">
            {formatLang(
              summary.totalUpdates === 1 ? LANG_KEYS.TERM_MANAGER_PLAN_SINGULAR : LANG_KEYS.TERM_MANAGER_PLAN,
              { id: plan.planId.slice(0, 12), count: summary.totalUpdates },
              lang,
            )}
          </Typography>
          {!planIsCurrent ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              {getLangText(LANG_KEYS.TERM_MANAGER_STALE, lang)}
            </Alert>
          ) : null}
          {summary.blocking.map((reason) => (
            <Alert severity="error" key={reason} sx={{ mt: 1 }}>
              {reason}
            </Alert>
          ))}
          {summary.warnings.map((warning) => (
            <Alert severity="info" key={warning} sx={{ mt: 1 }}>
              {warning}
            </Alert>
          ))}
          {summary.paidCallNotice && !noticePhases.has(5) ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              {summary.paidCallNotice}
            </Alert>
          ) : null}
          {summary.deletionInventory && !noticePhases.has(4) ? (
            <Alert severity="info" sx={{ mt: 1 }}>
              {formatLang(
                summary.deletionInventory.totalEnumerated === 1
                  ? LANG_KEYS.TERM_MANAGER_INVENTORY_SINGULAR
                  : LANG_KEYS.TERM_MANAGER_INVENTORY,
                { count: summary.deletionInventory.totalEnumerated },
                lang,
              )}
              {summary.deletionInventory.found.length > 0
                ? formatLang(
                    LANG_KEYS.TERM_MANAGER_FOUND,
                    {
                      items: summary.deletionInventory.found
                        .map((entry) => `${entry.enumerated} ${entry.label}`)
                        .join(', '),
                    },
                    lang,
                  )
                : getLangText(LANG_KEYS.TERM_MANAGER_FOUND_NONE, lang)}
              {summary.deletionInventory.notInventoried.length > 0
                ? formatLang(
                    LANG_KEYS.TERM_MANAGER_UNKNOWN,
                    { items: summary.deletionInventory.notInventoried.map((entry) => entry.label).join(', ') },
                    lang,
                  )
                : getLangText(LANG_KEYS.TERM_MANAGER_ALL_LOADED, lang)}
            </Alert>
          ) : null}
          {summary.legacyPropagation && !noticePhases.has(6) ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              {formatLang(
                LANG_KEYS.TERM_MANAGER_LEGACY,
                {
                  rows: summary.legacyPropagation.totalLegacyIndexRecords,
                  deactivated: summary.legacyPropagation.totalDeactivatedIndexRecords,
                  sources: summary.legacyPropagation.totalRegenerationSources,
                },
                lang,
              )}
              <Box component="ul" sx={{ mt: 1, mb: 0, pl: 2 }}>
                {summary.legacyPropagation.scopes.map((scope) => (
                  <li key={scope.scopeId}>
                    {formatLang(
                      LANG_KEYS.TERM_MANAGER_SCOPE,
                      {
                        type:
                          scope.scopeType === 'character'
                            ? getLangText(LANG_KEYS.TERM_SCOPE_CHARACTER, lang)
                            : scope.scopeType === 'session'
                              ? getLangText(LANG_KEYS.TERM_SCOPE_SESSION, lang)
                              : scope.scopeType,
                        id: scope.scopeId,
                        rows: scope.legacyIndexRecordCount,
                        sources: scope.legacySourceCount,
                        deactivated: scope.deactivatedIndexRecordCount,
                        before: scope.preDeletionTermMapHash,
                        after: scope.postDeletionTermMapHash,
                      },
                      lang,
                    )}
                  </li>
                ))}
              </Box>
            </Alert>
          ) : null}

          {summary.changing.length > 0 ? (
            <GroupSection title={getLangText(LANG_KEYS.TERM_MANAGER_CHANGING, lang)} rows={summary.changing} />
          ) : null}
          {summary.reportedOnly.length > 0 ? (
            <GroupSection
              title={getLangText(LANG_KEYS.TERM_MANAGER_PRESERVED, lang)}
              rows={summary.reportedOnly}
              muted
            />
          ) : null}
          {summary.untouched.length > 0 ? (
            <GroupSection title={getLangText(LANG_KEYS.TERM_MANAGER_UNTOUCHED, lang)} rows={summary.untouched} muted />
          ) : null}

          <Divider sx={{ my: 3 }} />
          <Stack spacing={1}>
            <FormControlLabel
              control={<Checkbox checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} />}
              label={getLangText(LANG_KEYS.TERM_MANAGER_REVIEW, lang)}
            />
            <Box>
              <Button
                variant="contained"
                color="warning"
                disabled={!availability.canApply || isApplying}
                onClick={() => void runApply()}
              >
                {isApplying
                  ? getLangText(LANG_KEYS.TERM_MANAGER_UI_15, lang)
                  : getLangText(LANG_KEYS.TERM_MANAGER_UI_16, lang)}
              </Button>
            </Box>
            {availability.reason ? (
              <Typography variant="caption" color="text.secondary">
                {availability.reason}
              </Typography>
            ) : null}
          </Stack>
        </Box>
      ) : null}
    </Container>
  );
}
