import React, { useMemo, useState } from 'react';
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
const OPERATION_OPTIONS: { value: TermChangeOperation; label: string; help: string }[] = [
  {
    value: 'correct',
    label: 'Correct a stored spelling',
    help: 'Replaces the canonical English spelling everywhere this character generated it. The old spelling is never kept as an alias.',
  },
  {
    value: 'create',
    label: 'Register a missing term',
    help: 'Adds a canonical term row for a Korean term this character has no row for, and corrects any misspelling of it in the same plan. If a row already exists it is corrected instead.',
  },
  {
    value: 'merge',
    label: 'Merge two Korean spellings',
    help: 'Two Korean spellings resolved to one row. The losing row is deleted and its generated data is corrected to the surviving canonical value.',
  },
  {
    value: 'delete',
    label: 'Delete a term',
    help: 'Removes the canonical row. It chooses no replacement spelling, so it is refused while generated data still uses the term.',
  },
];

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

const GroupSection: React.FC<{ title: string; rows: TermPreviewRow[]; muted?: boolean }> = ({ title, rows, muted }) => (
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
              {row.updateCount} change{row.updateCount === 1 ? '' : 's'}
            </Typography>
            {row.requiresPaidReembed ? (
              <Typography variant="caption" color="warning.main">
                costs a provider call
              </Typography>
            ) : null}
            {row.destructive ? (
              <Typography variant="caption" color="warning.main">
                rewrites existing text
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
                  <TableCell>Target</TableCell>
                  <TableCell>Field</TableCell>
                  <TableCell>Before</TableCell>
                  <TableCell>After</TableCell>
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
  const [form, setForm] = useState<TermChangeFormValues>(emptyTermChangeForm());
  const [plan, setPlan] = useState<TermChangePreview>();
  const [reviewed, setReviewed] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [outcome, setOutcome] = useState<string>();

  const request = useMemo(
    () => (canPreview(characterId, form) ? buildTermChangeRequest(characterId, form) : undefined),
    [characterId, form],
  );
  const summary = plan ? summarizePreview(plan) : undefined;
  const availability = applyAvailability(plan, request, reviewed);
  const planIsCurrent = matchesRequest(plan, request);
  const problems = termChangeFormProblems(characterId, form);
  const problemFor = (field: keyof TermChangeFormValues) => problems.find((problem) => problem.field === field);
  const selectedOperation = OPERATION_OPTIONS.find((option) => option.value === form.operation)!;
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
      setFailure(error instanceof Error ? error.message : 'The preview failed.');
    }
  };

  const runApply = async () => {
    const applyRequest = buildApplyRequest(plan, request, reviewed);
    if (!applyRequest) return;
    setFailure(undefined);
    try {
      const result = await onApply(applyRequest);
      setOutcome(summarizeApplyResult(result));
      setPlan(undefined);
      setReviewed(false);
      onInventoryRefresh();
    } catch (error) {
      setFailure(
        error instanceof Error
          ? `${error.message} The plan may have changed; request a new preview before trying again.`
          : 'The apply failed.',
      );
    }
  };

  return (
    <Container maxWidth="lg" sx={{ py: 3 }}>
      <Typography variant="h5">Canonical terms</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {characterName} stores {inventory.terms.length} canonical term{inventory.terms.length === 1 ? '' : 's'}. A
        spelling correction replaces the canonical value everywhere it is generated; it never adds the old spelling as
        an alias.
      </Typography>

      <GlassPaper sx={{ p: 2 }}>
        <Typography variant="subtitle1">Stored spellings</Typography>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Korean term</TableCell>
              <TableCell>Canonical spellings</TableCell>
              <TableCell>Misspellings still in generated data</TableCell>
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
                    ? 'none'
                    : term.noncanonicalVariants.map((variant) => variant.variant).join(', ')}
                </TableCell>
                <TableCell>
                  <Button
                    size="small"
                    onClick={() => update('koreanTerm', term.koreanTerm)}
                    disabled={term.storedSpellings.length !== 1}
                    title={
                      term.storedSpellings.length === 1
                        ? 'Load this term into the correction form'
                        : 'This term stores more than one spelling; pick one to correct manually'
                    }
                  >
                    Correct
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </GlassPaper>

      <Typography variant="h6" sx={{ mt: 4 }}>
        Change a canonical term
      </Typography>
      <GlassPaper sx={{ p: 2, mt: 1 }}>
        <Stack spacing={2}>
          <TextField
            select
            label="What do you want to do?"
            value={form.operation}
            onChange={(event) => changeOperation(event.target.value as TermChangeOperation)}
            size="small"
            fullWidth
            helperText={selectedOperation.help}
          >
            {OPERATION_OPTIONS.map((option) => (
              <MenuItem key={option.value} value={option.value}>
                {option.label}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label="Korean term"
            value={form.koreanTerm}
            onChange={(event) => update('koreanTerm', event.target.value)}
            size="small"
            fullWidth
            error={Boolean(problemFor('koreanTerm'))}
            helperText={problemFor('koreanTerm')?.message}
          />
          {form.operation === 'merge' ? (
            <TextField
              label="Duplicate Korean term to remove"
              value={form.duplicateKoreanTerm}
              onChange={(event) => update('duplicateKoreanTerm', event.target.value)}
              size="small"
              fullWidth
              error={Boolean(problemFor('duplicateKoreanTerm'))}
              helperText={
                problemFor('duplicateKoreanTerm')?.message ??
                'The row for this Korean spelling is deleted; its generated data is corrected to the canonical value below.'
              }
            />
          ) : null}
          {asksForEnglishSpelling ? (
            <TextField
              label="Canonical English spelling"
              value={form.canonicalEnglishTerm}
              onChange={(event) => update('canonicalEnglishTerm', event.target.value)}
              size="small"
              fullWidth
              error={Boolean(problemFor('canonicalEnglishTerm'))}
              helperText={
                problemFor('canonicalEnglishTerm')?.message ??
                (form.operation === 'create'
                  ? 'This becomes the only active spelling, and a new canonical term row is created for it if the character has none.'
                  : 'This becomes the only active spelling. The first suggestion the model made is kept as history.')
              }
            />
          ) : null}
          {form.operation === 'delete' ? (
            <>
              <Alert severity="info">
                A delete chooses no replacement spelling. It is refused while any generated value in this character
                still uses the term, so correct the spelling first if the term is still in use.
              </Alert>
              <FormControlLabel
                control={
                  <Checkbox
                    checked={form.confirmNotAProperNoun}
                    onChange={(event) => update('confirmNotAProperNoun', event.target.checked)}
                  />
                }
                label="This is an ordinary noun that was never a proper name, not a misspelled one"
              />
              {form.confirmNotAProperNoun ? (
                <Alert severity="warning">
                  Only the canonical row will be deleted. The occurrences of its English form in summaries, flags and
                  memories are ordinary prose that was never wrong, so they are left exactly as they are and no text is
                  rewritten.
                </Alert>
              ) : null}
            </>
          ) : null}
          <FormControlLabel
            control={
              <Checkbox checked={form.includeLore} onChange={(event) => update('includeLore', event.target.checked)} />
            }
            label="Also rewrite lore and history documents (authored text, off by default)"
          />
          <FormControlLabel
            control={
              <Checkbox
                checked={form.includeAuthoritativeSourceText}
                onChange={(event) => update('includeAuthoritativeSourceText', event.target.checked)}
              />
            }
            label="Also rewrite raw conversation entries (the authoritative transcript, off by default)"
          />
          <FormControlLabel
            control={
              <Checkbox
                checked={form.allowPaidReembed}
                onChange={(event) => update('allowPaidReembed', event.target.checked)}
              />
            }
            label="Allow paid re-embedding when a vector's text actually changed"
          />
          {form.allowPaidReembed ? (
            <TextField
              label="Maximum paid embedding calls I accept"
              type="number"
              size="small"
              value={form.maxPaidEmbeddingCalls}
              onChange={(event) => update('maxPaidEmbeddingCalls', Number(event.target.value))}
              sx={{ maxWidth: 280 }}
            />
          ) : null}
          <TextField
            label="Maximum generated values this may rewrite"
            type="number"
            size="small"
            value={form.maxFieldUpdates}
            onChange={(event) => update('maxFieldUpdates', Number(event.target.value))}
            helperText="A fence, not a suggestion. A plan larger than this is refused until you raise it deliberately."
            sx={{ maxWidth: 320 }}
          />
          <Box>
            <Button variant="contained" disabled={!request || isPreviewing} onClick={() => void runPreview()}>
              {isPreviewing ? 'Planning…' : 'Preview the change'}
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
        <Alert severity={outcome.includes('still found') ? 'warning' : 'success'} sx={{ mt: 2 }}>
          {outcome}
        </Alert>
      ) : null}

      {plan && summary ? (
        <Box sx={{ mt: 3 }}>
          <Typography variant="h6">{summary.headline}</Typography>
          <Typography variant="caption" color="text.secondary">
            Plan {plan.planId.slice(0, 12)}… · {summary.totalUpdates} value{summary.totalUpdates === 1 ? '' : 's'}{' '}
            change
            {summary.totalUpdates === 1 ? '' : 's'}
          </Typography>
          {!planIsCurrent ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              The form no longer matches this plan. Request a new preview.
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
          {summary.paidCallNotice ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              {summary.paidCallNotice}
            </Alert>
          ) : null}
          {summary.deletionInventory ? (
            <Alert severity="info" sx={{ mt: 1 }}>
              Deletion inventory (read-only, nothing is cleaned up or regenerated by this plan):{' '}
              {summary.deletionInventory.totalEnumerated} artifact
              {summary.deletionInventory.totalEnumerated === 1 ? '' : 's'} enumerated.
              {summary.deletionInventory.found.length > 0
                ? ` Found: ${summary.deletionInventory.found
                    .map((entry) => `${entry.enumerated} ${entry.label}`)
                    .join(', ')}.`
                : ' No artifacts of any loaded kind were found.'}
              {summary.deletionInventory.notInventoried.length > 0
                ? ` Not inventoried, so these counts are unknown rather than zero: ${summary.deletionInventory.notInventoried
                    .map((entry) => entry.label)
                    .join(', ')}.`
                : ' Every artifact kind was loaded.'}
            </Alert>
          ) : null}
          {summary.legacyPropagation ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              Legacy derived index rows reached by scope and generator:{' '}
              {summary.legacyPropagation.totalLegacyIndexRecords} row
              {summary.legacyPropagation.totalLegacyIndexRecords === 1 ? '' : 's'}.{' '}
              {summary.legacyPropagation.totalDeactivatedIndexRecords} deactivated now and{' '}
              {summary.legacyPropagation.totalRegenerationSources} parent source
              {summary.legacyPropagation.totalRegenerationSources === 1 ? '' : 's'} queued to be rebuilt from the
              authoritative source. This re-embedding is covered by this single confirmation — there is no second cost
              approval, and no external call happens until after the delete commits.
              <Box component="ul" sx={{ mt: 1, mb: 0, pl: 2 }}>
                {summary.legacyPropagation.scopes.map((scope) => (
                  <li key={scope.scopeId}>
                    {scope.scopeType} {scope.scopeId}: {scope.legacyIndexRecordCount} row
                    {scope.legacyIndexRecordCount === 1 ? '' : 's'} across {scope.legacySourceCount} source
                    {scope.legacySourceCount === 1 ? '' : 's'}, {scope.deactivatedIndexRecordCount} deactivated.
                    Term-map hash {scope.preDeletionTermMapHash} &rarr; {scope.postDeletionTermMapHash}.
                  </li>
                ))}
              </Box>
            </Alert>
          ) : null}

          {summary.changing.length > 0 ? <GroupSection title="Will change" rows={summary.changing} /> : null}
          {summary.reportedOnly.length > 0 ? (
            <GroupSection title="Found but preserved" rows={summary.reportedOnly} muted />
          ) : null}
          {summary.untouched.length > 0 ? <GroupSection title="No occurrences" rows={summary.untouched} muted /> : null}

          <Divider sx={{ my: 3 }} />
          <Stack spacing={1}>
            <FormControlLabel
              control={<Checkbox checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} />}
              label="I have reviewed this plan and want to apply it"
            />
            <Box>
              <Button
                variant="contained"
                color="warning"
                disabled={!availability.canApply || isApplying}
                onClick={() => void runApply()}
              >
                {isApplying ? 'Applying…' : 'Apply the reviewed plan'}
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
