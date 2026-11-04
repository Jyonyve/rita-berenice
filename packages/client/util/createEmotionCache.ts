// src/shared/config/createEmotionCache.ts

import createCache, { EmotionCache } from '@emotion/cache';

// This simple check determines if the code is running in a browser.
const isBrowser = typeof document !== 'undefined';

/**
 * Creates the client-side Emotion cache for the CSR app.
 * It uses the designated insertion point in the <head> when available.
 * @returns {EmotionCache} A configured Emotion cache instance.
 */
export function createEmotionCache(): EmotionCache {
  let insertionPoint: HTMLElement | undefined;

  if (isBrowser) {
    // On the client, we find the meta tag you have in your index.html.
    const emotionInsertionPoint = document.querySelector<HTMLMetaElement>('meta[name="emotion-insertion-point"]');
    // The '??' operator provides a fallback to undefined if the element isn't found.
    insertionPoint = emotionInsertionPoint ?? undefined;
  }

  // On the client, `insertionPoint` will be the DOM element, which is also correct.
  return createCache({ key: 'mui', insertionPoint });
}
