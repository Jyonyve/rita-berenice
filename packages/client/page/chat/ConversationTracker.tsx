import { Box, Typography, useTheme } from '@mui/material';
import type { Theme } from '@mui/material';
import { LANG_KEYS, getTrackerPreset } from '@rita-berenice/shared/config';
import type { ConversationTracker } from '@rita-berenice/shared/domain';
import { renderTrackerTemplate, validateTrackerValues } from '@rita-berenice/shared/util';
import { getLangText } from '../../util/translateUtils.js';
import { SafeRichText } from '../../layout/component/SafeRichText.js';
import { styleEntryFont } from '../../util/styleUtils.js';
import { useCallback, useEffect, useRef } from 'react';

const TRACKER_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'">`;
const TRACKER_VIEWPORT = '<meta name="viewport" content="width=device-width,initial-scale=1">';
const TRACKER_BASE_STYLE =
  '<style>html{margin:0!important;padding:0!important;width:100%!important;height:auto!important;min-height:0!important;overflow:visible!important}body{margin:0!important;padding:0!important;width:100%!important;height:auto!important;min-height:0!important;overflow:visible!important;overflow-wrap:anywhere}details>summary{cursor:pointer}img,table,pre{max-width:100%}</style>';

const buildLegacyStatusStyle = (theme: Theme): string =>
  `<style>details.legacy-status-card{margin:8px 0;border-left:2px solid ${theme.palette.warning.main};border-radius:${theme.shape.borderRadius}px;background-color:${theme.palette.action.hover};color:${theme.palette.text.secondary};font-size:var(--chat-font-size,1rem);font-weight:var(--chat-font-weight,400);font-style:normal;line-height:1.65;overflow:hidden;overflow-wrap:anywhere}details.legacy-status-card>summary{cursor:pointer;padding:6px 8px;color:${theme.palette.text.secondary};font-size:inherit;line-height:inherit;font-weight:700;font-style:normal;user-select:none}details.legacy-status-card>.legacy-status-body{margin:0 8px}details.legacy-status-card .legacy-status-body p{margin:6px 0}details.legacy-status-card summary:focus-visible{outline:2px solid ${theme.palette.primary.main};outline-offset:-2px}</style>`;

export const buildTrackerSrcDoc = (html: string, name: string, theme?: Theme): string => {
  const hasDisclosure = /<details\b/i.test(html);
  const content = hasDisclosure ? html : `<details><summary>${name}</summary>${html}</details>`;
  const legacyStyle =
    theme && /<details\b[^>]*\bclass=["'][^"']*\blegacy-status-card\b/i.test(content)
      ? buildLegacyStatusStyle(theme)
      : '';
  if (/<html\b/i.test(content)) {
    const headContent = `${TRACKER_CSP}${TRACKER_VIEWPORT}${TRACKER_BASE_STYLE}${legacyStyle}`;
    return /<head\b[^>]*>/i.test(content)
      ? content.replace(/<head\b([^>]*)>/i, `<head$1>${headContent}`)
      : content.replace(/<html\b([^>]*)>/i, `<html$1><head>${headContent}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${TRACKER_CSP}${TRACKER_VIEWPORT}${TRACKER_BASE_STYLE}${legacyStyle}</head><body>${content}</body></html>`;
};

export const getTrackerDefinition = (tracker: ConversationTracker) => {
  const id = tracker.preset?.id;
  const version = tracker.preset?.version;
  if (typeof id !== 'string' || !id || typeof version !== 'string' || !version) return undefined;
  return getTrackerPreset(id, version);
};

export const resolveRenderableTrackerValues = (
  tracker: ConversationTracker,
  definition: NonNullable<ReturnType<typeof getTrackerDefinition>>,
): Record<string, string> | undefined => {
  const values = tracker.values;
  if (tracker.status !== 'complete' || !values || typeof values !== 'object' || Array.isArray(values)) return undefined;
  if (validateTrackerValues(definition, values)) return values;

  const isLegacyPreset = definition.id === 'starter-original-legacy' || definition.id === 'starter-spinoff-legacy';
  if (!isLegacyPreset) return undefined;
  const keys = definition.fields.map(({ key }) => key).sort();
  if (Object.keys(values).sort().join('\0') !== keys.join('\0')) return undefined;
  const normalized: Record<string, string> = {};
  for (const key of keys) {
    const value = values[key];
    if (typeof value === 'string') normalized[key] = value;
    else if (typeof value === 'boolean') normalized[key] = String(value);
    else if (typeof value === 'number' && Number.isFinite(value)) normalized[key] = String(value);
    else return undefined;
  }
  return validateTrackerValues(definition, normalized) ? normalized : undefined;
};

export const ConversationTrackerDisplay = ({ tracker }: { tracker: ConversationTracker }) => {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const observerRef = useRef<ResizeObserver>(undefined);
  const theme = useTheme();
  const definition = getTrackerDefinition(tracker);
  const renderableValues = definition ? resolveRenderableTrackerValues(tracker, definition) : undefined;
  const html =
    definition && renderableValues
      ? renderTrackerTemplate(definition, renderableValues, {
          characterName: tracker.characterName,
          userName: tracker.userName,
        })
      : '';

  const isLegacyPreset = definition?.id === 'starter-original-legacy' || definition?.id === 'starter-spinoff-legacy';
  const srcDoc = html ? buildTrackerSrcDoc(html, definition?.name ?? '', theme) : '';

  const measureFrame = useCallback(() => {
    const frame = frameRef.current;
    const document = frame?.contentDocument;
    if (!frame || !document?.body) return;
    if (document.querySelector('.legacy-status-card')) {
      const frameStyle = window.getComputedStyle(frame);
      for (const property of ['--chat-font-size', '--chat-font-weight'] as const) {
        const value = frameStyle.getPropertyValue(property).trim();
        if (value) document.documentElement.style.setProperty(property, value);
      }
      document.body.style.fontFamily = frameStyle.fontFamily;
    }
    const body = document.body;
    const height = Math.ceil(Math.max(body.scrollHeight, body.getBoundingClientRect().height));
    const nextHeight = `${Math.max(56, height + 2)}px`;
    if (frame.style.height !== nextHeight) frame.style.height = nextHeight;
  }, []);

  const handleFrameLoad = useCallback(() => {
    observerRef.current?.disconnect();
    const frameDocument = frameRef.current?.contentDocument;
    if (!frameDocument?.body) return;
    observerRef.current = new ResizeObserver(measureFrame);
    observerRef.current.observe(frameDocument.body);
    frameDocument.addEventListener('toggle', measureFrame, true);
    measureFrame();
  }, [measureFrame]);

  useEffect(() => {
    window.addEventListener('resize', measureFrame);
    return () => {
      window.removeEventListener('resize', measureFrame);
      observerRef.current?.disconnect();
      const frameDocument = frameRef.current?.contentDocument;
      frameDocument?.removeEventListener('toggle', measureFrame, true);
    };
  }, [measureFrame, srcDoc]);

  if (!html) {
    return (
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
        {getLangText(LANG_KEYS.TRACKER_VALUES_UNAVAILABLE)}
      </Typography>
    );
  }

  if (isLegacyPreset) {
    return (
      <SafeRichText
        text={html}
        role="assistant"
        className={styleEntryFont('assistant', 'action')}
        sx={{
          mt: 1,
          fontSize: 'var(--chat-font-size, 1rem)',
          fontWeight: 'var(--chat-font-weight, 400)',
        }}
      />
    );
  }

  return (
    <Box
      component="iframe"
      title={getLangText(LANG_KEYS.TRACKER_FRAME_TITLE)}
      sandbox="allow-same-origin"
      srcDoc={srcDoc}
      ref={frameRef}
      onLoad={handleFrameLoad}
      loading="lazy"
      sx={{
        display: 'block',
        width: '100%',
        height: 56,
        minHeight: 56,
        border: 0,
        borderRadius: 1,
        mt: 1,
      }}
    />
  );
};
