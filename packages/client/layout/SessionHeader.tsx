import React from 'react';
import { Avatar, Box, Menu, MenuItem, Toolbar, Tooltip, Typography } from '@mui/material';
import AccountCircleIcon from '@mui/icons-material/AccountCircle';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import AutoStoriesOutlinedIcon from '@mui/icons-material/AutoStoriesOutlined';
import ImageIcon from '@mui/icons-material/Image';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { getLangText } from '../util/translateUtils.js';
import { titleFontFamily } from '../style/typography.js';
import { GlassAppBar } from './component/glass/index.js';
import { InlineEditableField } from './component/InlineEditableField.js';
import { HeaderIconButton, RomanticTitle } from './component/index.js';
import { AccountMenuControl, type AccountMenuControlProps } from './component/AccountMenuControl.js';

export const SESSION_CONTROLS_ID = 'session-controls';

export interface SessionHeaderInfo {
  characterId: string;
  profileShowName: string;
  avatarUrl?: string;
  profileAvatarUrl?: string;
  mobileImageUrl?: string;
  sessionId?: string;
  sessionTitle?: string;
}
export type SessionHeaderSection = 'chat' | 'lore' | 'document' | 'term';

type SessionHeaderProps = {
  info: SessionHeaderInfo;
  onCharacter: () => void;
  onProfile: () => void;
  onSession: () => void;
  onSessionTitleSave: (title: string) => Promise<void>;
  onSessionLore: () => void;
  onDocuments: () => void;
  onImage: () => void;
  activeSection: SessionHeaderSection;
  hidden?: boolean;
} & AccountMenuControlProps;

export function SessionHeader({
  info,
  onCharacter,
  onProfile,
  onSession,
  onSessionTitleSave,
  onSessionLore,
  onDocuments,
  onImage,
  activeSection,
  hidden = false,
  isLoggedIn,
  isSessionLoading,
  isMenuOpen,
  menuAnchor,
  userAvatarUrl,
  onAccountMenuOpen,
  onAccountMenuClose,
  onLogin,
  onUser,
  onMyCharacters,
  onLogout,
}: SessionHeaderProps) {
  const [mobileCharacterMenu, setMobileCharacterMenu] = React.useState<HTMLElement>();
  const mobileMenuOpen = Boolean(mobileCharacterMenu);
  React.useEffect(() => {
    const dismiss = () => {
      setMobileCharacterMenu(undefined);
      onAccountMenuClose();
    };
    document.addEventListener('chat-header-dismiss', dismiss);
    return () => document.removeEventListener('chat-header-dismiss', dismiss);
  }, [onAccountMenuClose]);
  return (
    <GlassAppBar
      sx={{
        display: hidden ? 'none' : 'block',
        width: '100%',
        position: 'static',
        borderTop: 1,
        borderColor: 'divider',
        boxShadow: 'none',
      }}
    >
      <Toolbar sx={{ minHeight: { xs: 52, sm: 56 }, gap: 1 }}>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            flex: 1,
            minWidth: 0,
            gap: 1,
            overflow: 'hidden',
          }}
        >
          <HeaderIconButton
            size="small"
            onClick={(event) => {
              if (window.matchMedia('(max-width: 899px)').matches) setMobileCharacterMenu(event.currentTarget);
              else onCharacter();
            }}
            aria-label={info.characterId}
          >
            <Avatar src={info.avatarUrl} variant="circular" sx={{ width: 36, height: 36 }}>
              <AccountCircleIcon />
            </Avatar>
          </HeaderIconButton>
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              minWidth: 0,
              overflow: 'hidden',
            }}
          >
            <Typography
              component="button"
              type="button"
              variant="body1"
              fontFamily={titleFontFamily}
              color="secondary"
              onClick={onProfile}
              sx={{
                display: { xs: 'none', md: 'block' },
                maxWidth: '100%',
                cursor: 'pointer',
                border: 0,
                background: 'none',
                padding: 0,
                textAlign: 'left',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                '&:hover': { textDecoration: 'underline' },
              }}
            >
              {info.profileShowName}
            </Typography>
            {info.sessionId && info.sessionTitle !== undefined && (
              <Box sx={{ display: { xs: 'none', md: 'block' } }}>
                <InlineEditableField
                  initialValue={info.sessionTitle}
                  onSave={onSessionTitleSave}
                  inputAriaLabel={getLangText(LANG_KEYS.SESSION_TITLE)}
                  onTextClick={onSession}
                  showEditButton
                  typographyProps={{
                    color: 'textPrimary',
                    variant: 'caption',
                    sx: { maxWidth: { xs: '180px', md: '320px' } },
                  }}
                  textFieldProps={{ variant: 'standard', size: 'small' }}
                />
              </Box>
            )}
          </Box>
          <Box sx={{ display: { xs: 'flex', md: 'none' }, alignItems: 'center', gap: 0.25, flexShrink: 0 }}>
            {activeSection !== 'chat' ? (
              <Tooltip title={getLangText(LANG_KEYS.TERM_SCOPE_SESSION)}>
                <HeaderIconButton
                  size="small"
                  onClick={onSession}
                  aria-label={getLangText(LANG_KEYS.TERM_SCOPE_SESSION)}
                >
                  <ChatBubbleOutlineIcon />
                </HeaderIconButton>
              </Tooltip>
            ) : null}
            {activeSection !== 'lore' ? (
              <Tooltip title={getLangText(LANG_KEYS.SESSION_LORE)}>
                <HeaderIconButton size="small" onClick={onSessionLore} aria-label={getLangText(LANG_KEYS.SESSION_LORE)}>
                  <AutoStoriesOutlinedIcon />
                </HeaderIconButton>
              </Tooltip>
            ) : null}
            {activeSection !== 'document' ? (
              <Tooltip title={getLangText(LANG_KEYS.SESSION_DOCUMENTS)}>
                <HeaderIconButton
                  size="small"
                  onClick={onDocuments}
                  aria-label={getLangText(LANG_KEYS.SESSION_DOCUMENTS)}
                >
                  <DescriptionOutlinedIcon />
                </HeaderIconButton>
              </Tooltip>
            ) : null}
          </Box>
          <RomanticTitle
            variant="subtitle1"
            colorVariant="silver"
            component="div"
            onClick={onSessionLore}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') onSessionLore();
            }}
            sx={{ display: { xs: 'none', md: 'block' }, px: 1, whiteSpace: 'nowrap', cursor: 'pointer' }}
          >
            {getLangText(LANG_KEYS.SESSION_LORE)}
          </RomanticTitle>
          <RomanticTitle
            variant="subtitle1"
            colorVariant="silver"
            component="div"
            onClick={onDocuments}
            role="button"
            sx={{ display: { xs: 'none', md: 'block' }, px: 1, whiteSpace: 'nowrap' }}
          >
            {getLangText(LANG_KEYS.SESSION_DOCUMENTS)}
          </RomanticTitle>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
          {activeSection === 'chat' && info.mobileImageUrl && (
            <Tooltip title={getLangText(LANG_KEYS.VIEW_CHARACTER_IMAGE)}>
              <HeaderIconButton onClick={onImage} aria-label={getLangText(LANG_KEYS.VIEW_CHARACTER_IMAGE)}>
                <ImageIcon />
              </HeaderIconButton>
            </Tooltip>
          )}
          <Box id={SESSION_CONTROLS_ID} sx={{ display: 'flex', alignItems: 'center', flexShrink: 0 }} />
          <AccountMenuControl
            isLoggedIn={isLoggedIn}
            isSessionLoading={isSessionLoading}
            isMenuOpen={isMenuOpen}
            menuAnchor={menuAnchor}
            userAvatarUrl={userAvatarUrl}
            onAccountMenuOpen={onAccountMenuOpen}
            onAccountMenuClose={onAccountMenuClose}
            onLogin={onLogin}
            onUser={onUser}
            onMyCharacters={onMyCharacters}
            onLogout={onLogout}
          />
        </Box>
      </Toolbar>
      <Menu
        id="chat-character-menu"
        anchorEl={mobileCharacterMenu}
        open={mobileMenuOpen}
        onClose={() => setMobileCharacterMenu(undefined)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        transformOrigin={{ vertical: 'top', horizontal: 'left' }}
      >
        <MenuItem
          onClick={() => {
            setMobileCharacterMenu(undefined);
            onCharacter();
          }}
          sx={{ minHeight: 44, justifyContent: 'center' }}
        >
          <Avatar src={info.avatarUrl} sx={{ width: 32, height: 32 }} />
        </MenuItem>
        <MenuItem
          onClick={() => {
            setMobileCharacterMenu(undefined);
            onProfile();
          }}
          sx={{ minHeight: 44, justifyContent: 'center' }}
        >
          <Avatar src={info.profileAvatarUrl ?? userAvatarUrl} sx={{ width: 32, height: 32 }} />
        </MenuItem>
      </Menu>
    </GlassAppBar>
  );
}
