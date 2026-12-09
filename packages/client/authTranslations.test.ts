import assert from 'node:assert/strict';
import test from 'node:test';
import { EmailPasswordPreBuiltUI } from 'supertokens-auth-react/recipe/emailpassword/prebuiltui.js';
import { koreanAuthTranslations } from './authTranslations.js';

test('Korean covers every renderable SDK authentication translation', () => {
  const english = EmailPasswordPreBuiltUI.languageTranslations.en as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(english)) {
    if (value === undefined) continue; // Backend messages are already human-readable English.
    assert.ok(Object.hasOwn(koreanAuthTranslations, key), `Missing Korean translation: ${key}`);
    assert.doesNotMatch(
      koreanAuthTranslations[key],
      /\b(?:AUTH_PAGE|EMAIL_PASSWORD|EMAIL_VERIFICATION|BRANDING|ERROR)_[A-Z_]+\b/,
    );
    if (value === '') assert.equal(koreanAuthTranslations[key], '', `Empty SDK suffix: ${key}`);
  }
});
