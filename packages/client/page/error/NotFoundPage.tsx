import { Box, Typography } from '@mui/material';
import { GlassButton } from '../../layout/component/glass/GlassButton.js';
import { useHref } from 'react-router';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { getLangText } from '../../util/translateUtils.js';
import { useLanguage } from '../../provider/LanguageProvider.js';

export function NotFoundPage() {
  const homeHref = useHref('/');
  const { lang } = useLanguage();
  return (
    <Box
      display="flex"
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      minHeight="100vh"
      bgcolor="background.default"
      color="text.primary"
    >
      <Typography component="h1" variant="h5" color="textSecondary" mb={2}>
        {getLangText(LANG_KEYS.PAGE_NOT_FOUND, lang)}
      </Typography>
      <GlassButton href={homeHref} component="a">
        {getLangText(LANG_KEYS.GO_HOME, lang)}
      </GlassButton>
    </Box>
  );
}
