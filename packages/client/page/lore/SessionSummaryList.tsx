import { useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import type { RecapInfo } from '@rita-berenice/shared/domain';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { useLanguage } from '../../provider/LanguageProvider.js';
import { formatLang, getLangText } from '../../util/translateUtils.js';
import { formatSummaryTurnScope } from './loreScope.js';

export function SessionSummaryList({
  factualSummaries,
  relationshipSummaries,
}: {
  factualSummaries: RecapInfo[];
  relationshipSummaries: RecapInfo[];
}) {
  const { lang } = useLanguage();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const labels = {
    recap: getLangText(LANG_KEYS.I18N_STORY_EVENTS),
    relationship: getLangText(LANG_KEYS.I18N_RELATIONSHIP_CHANGES),
    stateAt: getLangText(LANG_KEYS.RELATIONSHIP_STATE_AT, lang),
    evaluation: getLangText(LANG_KEYS.EVALUATION_WINDOW, lang),
    turns: getLangText(LANG_KEYS.TURN_RANGE, lang),
  };
  const byRange = new Map<string, RecapInfo[]>();
  for (const item of [...factualSummaries, ...relationshipSummaries]) {
    const key =
      item.turnStart == undefined || item.turnEnd == undefined
        ? `id:${item.recapId}`
        : `${item.turnStart}:${item.turnEnd}`;
    const group = byRange.get(key);
    if (group) group.push(item);
    else byRange.set(key, [item]);
  }
  const entries = [...byRange].sort(([, [a]], [, [b]]) => b.turnEnd - a.turnEnd || b.turnStart - a.turnStart);
  return (
    <Stack spacing={1.5} sx={{ width: '100%', maxWidth: 760, mx: 'auto' }}>
      {entries.map(([key, items]) => {
        const { turnStart } = items[0];
        return (
          <Box key={key}>
            {turnStart != undefined && (
              <Typography component="h3" variant="subtitle2" sx={{ mb: 1 }}>
                {formatLang(LANG_KEYS.I18N_TURN_NUMBER, { count: String(turnStart) }, lang)}
              </Typography>
            )}
            <Stack spacing={1}>
              {items.map((item) => {
                const relationship = item.type === 'relationship';
                const expanded = Boolean(open[item.recapId]);
                return (
                  <Box
                    key={item.recapId}
                    sx={(theme) => ({
                      bgcolor: theme.palette.mode === 'dark' ? '#28292b' : '#f0f1f2',
                      color: theme.palette.mode === 'dark' ? '#f5f5f5' : '#202124',
                      border: 1,
                      borderColor: 'divider',
                      borderRadius: 1,
                    })}
                  >
                    <Button
                      type="button"
                      fullWidth
                      color="inherit"
                      aria-expanded={expanded}
                      endIcon={<ExpandMoreIcon sx={{ transform: expanded ? 'rotate(180deg)' : undefined }} />}
                      onClick={() => setOpen((current) => ({ ...current, [item.recapId]: !current[item.recapId] }))}
                      sx={(theme) => ({
                        minHeight: 44,
                        justifyContent: 'space-between',
                        px: 1.5,
                        textTransform: 'none',
                        '&:hover': { bgcolor: theme.palette.mode === 'dark' ? '#393b3e' : '#e2e4e7' },
                        '&.Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: -3 },
                      })}
                    >
                      {relationship ? labels.relationship : labels.recap}
                    </Button>
                    {expanded && (
                      <Box sx={{ borderTop: 1, borderColor: 'divider', px: 1.5, py: 1.25 }}>
                        {relationship && item.turnStart != undefined && item.turnEnd != undefined && (
                          <Typography display="block" variant="caption" sx={{ mb: 0.75 }}>
                            {formatSummaryTurnScope(item, labels)}
                          </Typography>
                        )}
                        <Typography
                          sx={{ fontSize: '1rem', lineHeight: 1.65, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                        >
                          {item.content}
                        </Typography>
                      </Box>
                    )}
                  </Box>
                );
              })}
            </Stack>
          </Box>
        );
      })}
    </Stack>
  );
}
