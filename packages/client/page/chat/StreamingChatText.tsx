import { Box } from '@mui/material';
import { memo, type FC } from 'react';
import type { StreamingChatEntrySegment } from '@rita-berenice/shared/util';
import { ConversationEntry } from './ConversationEntry.js';

interface StreamingEntryProps {
  segment: StreamingChatEntrySegment;
  localizeDirections?: boolean;
}

const StreamingEntry: FC<StreamingEntryProps> = memo(({ segment, localizeDirections }) => (
  <Box data-stream-provisional={segment.provisional ? 'true' : undefined}>
    <ConversationEntry entry={segment.entry} role="assistant" localizeDirections={localizeDirections} />
  </Box>
));

interface StreamingChatTextProps {
  segments: StreamingChatEntrySegment[];
  localizeDirections?: boolean;
}

/** Streams parsed segments through the same safe, role-aware renderer used by completed turns. */
export const StreamingChatText: FC<StreamingChatTextProps> = memo(({ segments, localizeDirections }) => (
  <>
    {segments.map((segment) => (
      <StreamingEntry key={segment.key} segment={segment} localizeDirections={localizeDirections} />
    ))}
  </>
));
