import { LANG_KEYS, type LangKey } from '@rita-berenice/shared/config';
import { getLangText } from '../../util/translateUtils.js';
import { Box, Button, CircularProgress, Container, IconButton, Typography } from '@mui/material';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import React, { FC, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso';

import { useScrollEffect } from '../../hook/useScrollEffect.js';
import ChatLogRow, { ChatLogRowProps } from './ChatLogRow.jsx';
import { GlassCircularProgress, ScrollGlow } from '../../layout/component/index.js';
import { DisplayTurn, TempChatTurn } from '@rita-berenice/shared/domain';
import { ChatGenerationStage } from '@rita-berenice/shared/api';
import type { ChatDisplayMode } from './chatDisplayMode.js';
import { CHAT_FONT_WEIGHT_VALUES, type ChatFontSize, type ChatFontWeight } from './chatFontSize.js';
import type { PortraitUrlMap } from '@rita-berenice/shared/config';
import type { ChatMessage } from '@rita-berenice/shared/domain';
import type { RerollDisplayPhase } from './rerollDisplay.js';
import type { TempTurnEditState } from './rerollDisplay.js';
import type { StreamingChatEntrySegment } from '@rita-berenice/shared/util';
import { StreamingChatText } from './StreamingChatText.js';
import { jumpToLatest } from './chatScroll.js';

// Rough average height of one rendered turn, per display mode. Only an initial estimate for rows
// Virtuoso has not measured yet, so it does not need to be exact - it only needs to be closer to
// the truth than "however tall the newest turn happens to be". Conversation mode is taller because
// each turn draws two avatar bubbles.
const DEFAULT_TURN_HEIGHT: Record<ChatDisplayMode, number> = { conversation: 280, book: 200 };

const streamStatusText: Record<ChatGenerationStage, LangKey> = {
  preparing: LANG_KEYS.RESPONSE_PREPARING,
  retrieving: LANG_KEYS.MEMORIES_RECALLING,
  generating: LANG_KEYS.RESPONSE_WRITING,
  saving: LANG_KEYS.RESPONSE_SAVING,
};

interface ChatLogProps {
  allTurns: (DisplayTurn | TempChatTurn)[];
  onLoadOlder: () => Promise<void>;
  onRetryHistory: () => Promise<void>;
  currentTempSetNo: number;
  changeTempSetNo: (index: number) => void;
  isLoadingChat: boolean;
  isProcessing: boolean;
  rerollPhase: RerollDisplayPhase;
  onTempTurnEditStateChange: (state: TempTurnEditState) => void;
  clientError?: string;
  onSaveTempTurnText: (
    request: ChatMessage,
    responseText: string,
    trackerValues?: Record<string, string>,
    editSnapshot?: { updatedAt: string; setNo: number },
  ) => Promise<boolean>;
  onRegenerateResponse: (request?: ChatMessage, note?: string) => Promise<boolean>;
  onContinueResponse: () => void;
  onDeleteTempTurn: () => Promise<void>;
  onUpdateFixedTurn: (
    sequence: number,
    expectedUpdatedAt: string,
    expectedTracker: DisplayTurn['response']['tracker'],
    userText: string,
    botText: string,
    trackerValues?: Record<string, string>,
  ) => Promise<void>;
  onDeleteTurnsFromSequence: (sequence: number) => Promise<void>;
  shouldUseMobileLayout: boolean;
  streamingEntries: StreamingChatEntrySegment[];
  streamingStage?: ChatGenerationStage;
  // The focused index deliberately does NOT live here. It changes on every scroll tick, and
  // anything passed in here reaches every row, which would re-render and re-measure the whole
  // list while the user is scrolling. ChatPage owns that state; the log only reports focus.
  onFocusTurn: (index: number) => void; // Receive the handler
  displayMode: ChatDisplayMode;
  chatFontSize: ChatFontSize;
  chatFontWeight: ChatFontWeight;
  scrollGlowEnabled?: boolean;
  characterPortraitUrls?: PortraitUrlMap;
  characterAvatarUrls?: PortraitUrlMap;
  profileAvatarUrl?: string;
  userShowName: string;
  localizeDirections?: boolean;
}

export const ChatLog: FC<ChatLogProps> = memo(
  ({
    allTurns,
    onLoadOlder,
    onRetryHistory,
    isLoadingChat,
    isProcessing,
    rerollPhase,
    onTempTurnEditStateChange,
    clientError,
    streamingEntries,
    streamingStage,
    shouldUseMobileLayout,
    onFocusTurn,
    displayMode,
    chatFontSize,
    chatFontWeight,
    scrollGlowEnabled = true,
    currentTempSetNo,
    changeTempSetNo,
    onSaveTempTurnText,
    onRegenerateResponse,
    onContinueResponse,
    onDeleteTempTurn,
    onUpdateFixedTurn,
    onDeleteTurnsFromSequence,
    characterPortraitUrls,
    characterAvatarUrls,
    profileAvatarUrl,
    userShowName,
    localizeDirections,
  }) => {
    // --- HOOKS ---
    const { isScrolling, showTopGlow, showBottomGlow, scrollerRef, isScrollingChange } = useScrollEffect();

    // --- REFS ---
    const virtuosoRef = useRef<VirtuosoHandle>(null);
    const firstIndexState = useRef({ index: 1_000_000, firstSequence: allTurns[0]?.sequence });
    const oldFirst = firstIndexState.current.firstSequence;
    const newFirst = allTurns[0]?.sequence;
    if (oldFirst !== undefined && newFirst !== undefined && oldFirst !== newFirst) {
      const prepended = allTurns.findIndex((turn) => turn.sequence === oldFirst);
      if (prepended > 0) firstIndexState.current.index -= prepended;
    }
    firstIndexState.current.firstSequence = newFirst;
    const firstItemIndex = firstIndexState.current.index;
    const rangeTimeoutRef = useRef<NodeJS.Timeout>(undefined);

    // --- Jump-to-bottom button state ---
    const [isAtBottom, setIsAtBottom] = useState(true);
    const handleJumpToBottom = useCallback(() => {
      const lastIndex = allTurns.length - 1;
      if (lastIndex < 0) return;
      const reducedMotion =
        typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      jumpToLatest(virtuosoRef.current ?? undefined, reducedMotion);
    }, [allTurns.length]);

    // --- Handle viewport range changes with debouncing ---
    const handleRangeChanged = useCallback(
      (range: { startIndex: number; endIndex: number }) => {
        if (rangeTimeoutRef.current) clearTimeout(rangeTimeoutRef.current);

        rangeTimeoutRef.current = setTimeout(() => {
          const lastTurnIndex = allTurns.length - 1;
          if (lastTurnIndex < 0) return;

          let newFocusIndex = -1;
          if (range.startIndex - firstItemIndex >= lastTurnIndex - 1) {
            newFocusIndex = lastTurnIndex;
          } else {
            const actualEndIndex = Math.min(range.endIndex - firstItemIndex - 1, lastTurnIndex);
            const actualStartIndex = Math.max(range.startIndex - firstItemIndex, 0);
            newFocusIndex = Math.floor((actualStartIndex + actualEndIndex) / 2);
          }

          if (newFocusIndex !== -1) {
            onFocusTurn(newFocusIndex); // Call the parent's handler
          }
        }, 100);
      },
      [allTurns.length, onFocusTurn, firstItemIndex],
    );

    // --- Cleanup timeout on unmount ---
    useEffect(() => {
      return () => {
        if (rangeTimeoutRef.current) {
          clearTimeout(rangeTimeoutRef.current);
        }
      };
    }, []);

    // Virtuoso re-renders every mounted item whenever `itemContent` changes identity, so an
    // inline arrow here means a full re-render (and re-measure) on every parent render.
    const renderItemContent = useCallback(
      (_index: number, turn: DisplayTurn | TempChatTurn) => {
        const isTemp = 'setCount' in turn;
        const rowProps: ChatLogRowProps = {
          turn,
          isTemp,
          isProcessing: isTemp && isProcessing,
          rerollPhase: isTemp ? rerollPhase : 'idle',
          onEditStateChange: onTempTurnEditStateChange,
          displayMode,
          currentTempSetNo,
          changeTempSetNo,
          onSaveTempTurnText,
          onRegenerateResponse,
          onContinueResponse,
          onDeleteTempTurn,
          onUpdateFixedTurn,
          onDeleteTurnsFromSequence,
          characterPortraitUrls,
          characterAvatarUrls,
          profileAvatarUrl,
          userShowName,
          localizeDirections,
        };
        return displayMode === 'conversation' ? (
          <Container maxWidth="md" sx={{ py: 1 }}>
            <ChatLogRow {...rowProps} />
          </Container>
        ) : (
          <Box sx={{ py: 1, px: 1 }}>
            <ChatLogRow {...rowProps} />
          </Box>
        );
      },
      [
        isProcessing,
        rerollPhase,
        onTempTurnEditStateChange,
        displayMode,
        currentTempSetNo,
        changeTempSetNo,
        onSaveTempTurnText,
        onRegenerateResponse,
        onContinueResponse,
        onUpdateFixedTurn,
        onDeleteTurnsFromSequence,
        characterPortraitUrls,
        characterAvatarUrls,
        profileAvatarUrl,
        userShowName,
        localizeDirections,
      ],
    );

    // Keying by sequence instead of the default index keeps a turn's DOM (and its measured
    // height) attached to the same turn when the list shifts - notably when the temp turn at
    // the tail finalizes and a new temp turn takes its place.
    const computeItemKey = useCallback(
      (_index: number, turn: DisplayTurn | TempChatTurn) =>
        'setCount' in turn ? `temp-${turn.sequence}` : `fixed-${turn.sequence}`,
      [],
    );

    const StreamFooter = useCallback(
      () => (
        <>
          {isProcessing && (streamingEntries.length > 0 || streamingStage) ? (
            <Box role="status" aria-live="polite" aria-busy sx={{ px: 2, py: 1.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.75 }}>
                <CircularProgress size={14} color="inherit" />
                <Typography variant="caption" color="text.secondary">
                  {getLangText(streamingStage ? streamStatusText[streamingStage] : LANG_KEYS.RESPONSE_WRITING)}
                </Typography>
              </Box>
              {streamingEntries.length ? (
                <StreamingChatText segments={streamingEntries} localizeDirections={localizeDirections} />
              ) : null}
            </Box>
          ) : null}
        </>
      ),
      [isProcessing, streamingEntries, streamingStage, localizeDirections],
    );

    // A fresh `components` object remounts the footer on every render, which the streaming
    // text would otherwise trigger on every delta.
    const virtuosoComponents = useMemo(() => ({ Footer: StreamFooter }), [StreamFooter]);

    if (isLoadingChat && allTurns.length === 0) {
      return (
        <Box display="flex" justifyContent="center" alignItems="center" height="100%">
          <GlassCircularProgress colorVariant="silver" />
        </Box>
      );
    }

    return (
      <Box
        sx={{
          '--chat-font-size': `${chatFontSize}px`,
          '--chat-font-weight': CHAT_FONT_WEIGHT_VALUES[chatFontWeight],
          '@media (pointer: coarse), (max-width: 899px)': {
            '& .chat-turn-editor textarea': { fontSize: '16px' },
          },
          width: '100%',
          height: '100%',
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          minWidth: 0,
          overflow: 'hidden',
        }}
      >
        <Box
          sx={{
            position: 'relative',
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            overflow: 'hidden',
            py: 1,
          }}
        >
          {scrollGlowEnabled ? (
            <ScrollGlow
              showTop={showTopGlow}
              showBottom={showBottomGlow}
              isScrolling={isScrolling}
              shouldUseMobileLayout={shouldUseMobileLayout}
            />
          ) : null}
          <Virtuoso
            ref={virtuosoRef}
            style={{ height: '100%', width: '100%' }}
            data={allTurns}
            firstItemIndex={firstItemIndex}
            startReached={() => void onLoadOlder()}
            initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
            followOutput="auto"
            className="hide-scrollbar"
            // Without this, Virtuoso estimates every unmeasured row from a single "probe"
            // row - and since the log opens at the bottom, the probe is whatever the last
            // turn happens to be. Scrolling up then renders a batch at that wrong estimate,
            // measures the real heights, corrects the scroll, and repeats: the visible
            // rows drift up and back down. A fixed estimate keeps each correction small.
            defaultItemHeight={DEFAULT_TURN_HEIGHT[displayMode]}
            // Mount rows well above and below the viewport so their real heights are
            // measured while they are still off-screen. The correction then happens to
            // content the user cannot see, instead of under their eyes. The top side is
            // larger because scrolling back through history is the painful direction.
            increaseViewportBy={{ top: 1600, bottom: 800 }}
            computeItemKey={computeItemKey}
            // Direct DOM access with correct callback type
            scrollerRef={scrollerRef}
            isScrolling={isScrollingChange} // Fallback only
            rangeChanged={handleRangeChanged}
            atBottomStateChange={setIsAtBottom}
            itemContent={renderItemContent}
            components={virtuosoComponents}
          />
        </Box>
        {clientError ? (
          <Box sx={{ p: 1, textAlign: 'center' }}>
            <Typography role="alert" aria-live="assertive" color="error">
              {clientError}
            </Typography>
            <Button onClick={() => void onRetryHistory()}>{getLangText(LANG_KEYS.RETRY)}</Button>
          </Box>
        ) : null}
        {!isAtBottom && (
          <IconButton
            onClick={handleJumpToBottom}
            aria-label={getLangText(LANG_KEYS.JUMP_TO_LATEST_MESSAGE)}
            size="small"
            sx={{
              position: 'absolute',
              bottom: 12,
              right: 12,
              backgroundColor: 'rgba(0, 0, 0, 0.55)',
              color: 'white',
              '&:hover': { backgroundColor: 'rgba(0, 0, 0, 0.7)' },
              boxShadow: '0 2px 6px rgba(0,0,0,0.3)',
              zIndex: 5,
            }}
          >
            <KeyboardArrowDownIcon />
          </IconButton>
        )}
      </Box>
    );
  },
);
