import { LANG_KEYS, type LangCode } from '@rita-berenice/shared/config';
import { getLangAlertText } from '../../util/translateUtils.js';

export const getResponseLimitNotice = (lang?: LangCode): string =>
  getLangAlertText(LANG_KEYS.RESPONSE_LENGTH_LIMITED, lang);

export const getContinueResponseLabel = (lang?: LangCode): string =>
  getLangAlertText(LANG_KEYS.CONTINUE_RESPONSE, lang);
