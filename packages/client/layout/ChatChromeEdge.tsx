import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Box, IconButton } from '@mui/material';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { getLangText } from '../util/translateUtils.js';

interface ChatChromeEdgeProps {
  pinned: boolean;
  hovered: boolean;
  onHover: (hovered: boolean) => void;
  disabled: boolean;
  onToggle: () => void;
  onClose: () => void;
  children: (hidden: boolean) => ReactNode;
}

export function ChatChromeEdge({
  pinned,
  hovered,
  onHover,
  disabled,
  onToggle,
  onClose,
  children,
}: ChatChromeEdgeProps) {
  const pointerInside = useRef(false);
  const area = useRef<HTMLDivElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tap = useRef<{ id: number; x: number; y: number; invalid: boolean; released: boolean }>(undefined);
  const panelId = useId();
  const visible = !disabled && (pinned || hovered);
  const Icon = visible ? ExpandLessIcon : ExpandMoreIcon;

  useEffect(() => () => clearTimeout(timeout.current), []);

  useEffect(() => {
    const invalidateOtherPointer = (event: PointerEvent) => {
      if (tap.current && tap.current.id !== event.pointerId) tap.current.invalid = true;
    };
    document.addEventListener('pointerdown', invalidateOtherPointer, true);
    return () => document.removeEventListener('pointerdown', invalidateOtherPointer, true);
  }, []);

  useEffect(() => {
    if (!pinned) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const modal = target.closest('.MuiModal-root');
      // Only the modal receiving this pointer owns its dismissal.
      if (
        modal &&
        !modal.matches(
          '#account-menu, #session-setting-menu, #chat-character-menu, #chat-header-tracker-select, #chat-header-model-select',
        )
      ) {
        return;
      }
      const ownedPaper = target.closest(
        '#account-menu .MuiPaper-root, #session-setting-menu .MuiPaper-root, #chat-character-menu .MuiPaper-root, #chat-header-tracker-select .MuiPaper-root, #chat-header-model-select .MuiPaper-root',
      );
      if (ownedPaper || area.current?.contains(target)) return;
      // A nested Select backdrop can cover the parent menu or header. Its
      // own MUI handler closes the Select, while the parent stays open.
      if (modal?.matches('#chat-header-tracker-select, #chat-header-model-select')) {
        const containsPoint = (element: Element | null) => {
          if (!element) return false;
          const rect = element.getBoundingClientRect();
          return (
            event.clientX >= rect.left &&
            event.clientX <= rect.right &&
            event.clientY >= rect.top &&
            event.clientY <= rect.bottom
          );
        };
        if (
          containsPoint(area.current) ||
          containsPoint(document.querySelector('#session-setting-menu .MuiPaper-root'))
        )
          return;
      }
      if (target instanceof Element) {
        document.dispatchEvent(new Event('chat-header-dismiss'));
        onClose();
      }
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [onClose, pinned]);
  const closeAfterUse = () => {
    clearTimeout(timeout.current);
    const check = () => {
      if (pointerInside.current) return;
      const focused = document.activeElement;
      const keyboardUsingArea = area.current?.contains(focused) && focused?.matches(':focus-visible');
      // MUI menus live in a portal, so their active content is outside the panel DOM.
      const menuUsingHeader = Array.from(
        document.querySelectorAll(
          '#account-menu .MuiPaper-root, #session-setting-menu .MuiPaper-root, #chat-character-menu .MuiPaper-root, #chat-header-tracker-select .MuiPaper-root, #chat-header-model-select .MuiPaper-root',
        ),
      ).some((menu) => menu.getClientRects().length > 0 && !menu.closest('[aria-hidden="true"]'));
      if (keyboardUsingArea || menuUsingHeader) {
        timeout.current = setTimeout(check, 260);
      } else {
        onHover(false);
      }
    };
    timeout.current = setTimeout(check, 260);
  };

  return (
    <Box
      ref={area}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'mouse' || disabled) return;
        pointerInside.current = true;
        clearTimeout(timeout.current);
        onHover(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse') return;
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        pointerInside.current = false;
        if (hovered) closeAfterUse();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !visible || event.defaultPrevented) return;
        onClose();
        onHover(false);
        control.current?.focus();
      }}
      sx={{ position: 'relative', flexShrink: 0, zIndex: (theme) => theme.zIndex.appBar }}
    >
      {!disabled && !visible ? (
        <Box
          data-chat-hover-edge="top"
          aria-hidden="true"
          sx={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: 8,
            display: 'none',
            '@media (any-hover: hover) and (any-pointer: fine)': { display: 'block' },
          }}
        />
      ) : null}
      {!disabled && !visible ? (
        <Box
          component="button"
          type="button"
          aria-label={getLangText(LANG_KEYS.SHOW_CHAT_HEADER)}
          aria-controls={panelId}
          aria-expanded={false}
          tabIndex={-1}
          onPointerDown={(event) => {
            if (tap.current?.released) tap.current = undefined;
            if (!event.isPrimary || event.button !== 0 || tap.current) {
              if (tap.current) tap.current.invalid = true;
              return;
            }
            tap.current = { id: event.pointerId, x: event.clientX, y: event.clientY, invalid: false, released: false };
          }}
          onPointerMove={(event) => {
            const start = tap.current;
            if (
              start &&
              event.pointerId === start.id &&
              (Math.abs(event.clientX - start.x) > 8 || Math.abs(event.clientY - start.y) > 8)
            )
              start.invalid = true;
          }}
          onPointerUp={(event) => {
            const start = tap.current;
            if (!start || event.pointerId !== start.id || !event.isPrimary) return;
            if (Math.abs(event.clientX - start.x) > 8 || Math.abs(event.clientY - start.y) > 8) start.invalid = true;
            start.released = true;
          }}
          onPointerCancel={() => {
            tap.current = undefined;
          }}
          onClick={(event) => {
            const start = tap.current;
            tap.current = undefined;
            if (event.detail !== 0 && (!start || start.invalid || !start.released)) return;
            onToggle();
          }}
          sx={{
            display: 'none',
            '@media (pointer: coarse)': { display: 'block' },
            position: 'absolute',
            top: 0,
            left: '25%',
            width: '50%',
            height: 44,
            padding: 0,
            border: 0,
            background: 'transparent',
            zIndex: 2,
            '&:focus-visible': { outline: '2px solid', outlineOffset: '-2px' },
          }}
        />
      ) : null}
      {!disabled ? (
        <IconButton
          ref={control}
          aria-controls={panelId}
          aria-expanded={visible}
          aria-label={getLangText(visible ? LANG_KEYS.HIDE_CHAT_HEADER : LANG_KEYS.SHOW_CHAT_HEADER)}
          onClick={() => {
            onHover(false);
            onToggle();
          }}
          sx={{
            position: 'absolute',
            top: 2,
            left: 4,
            zIndex: 1,
            width: 44,
            height: 44,
            opacity: 0,
            pointerEvents: 'none',
            bgcolor: 'background.paper',
            '&:focus-visible': { opacity: 1, pointerEvents: 'auto' },
          }}
        >
          <Icon />
        </IconButton>
      ) : null}
      <Box
        id={panelId}
        data-chat-chrome="top"
        sx={
          visible
            ? {
                '@media (any-hover: hover) and (any-pointer: fine) and (prefers-reduced-motion: no-preference)': {
                  '& > header': {
                    position: 'relative',
                    animation: 'rita-chat-header-enter 240ms ease-out',
                  },
                  '@keyframes rita-chat-header-enter': {
                    from: { top: 'calc(-1 * max(var(--header-height, 0px), 64px))' },
                    to: { top: 0 },
                  },
                },
              }
            : undefined
        }
      >
        {children(!visible)}
      </Box>
    </Box>
  );
}
