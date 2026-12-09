/**
 * 고유명사 삭제 확인 흐름이 소유하는 문자열의 **위치**와, 서버가 보낸 자유 형식 알림의 표시 방식.
 *
 * 문구 자체는 여기 있지 않다. `LANG_KEYS` / `langConstants`에 있고, `formatLang`으로 읽는다. 이 파일은
 * 두 가지만 결정한다.
 *
 * 1. **어떤 카탈로그 키가 이 화면의 어느 요소에 붙는가.** 버튼 라벨과 접근성 설명이 같은 문구여야 하는
 *    곳은 같은 키를 읽는다. 두 벌로 관리하면 스크린 리더에게 한국어를 들려주고 눈에는 영어를 보여주는
 *    화면이 생긴다.
 * 2. **서버가 보낸 자유 형식 영문 줄을 어떻게 보여줄 것인가.** 서버 계약을 바꾸지 않고, 판단 로직으로
 *    파싱하지도 않는다.
 *
 * 두 번째 규칙이 이 파일에서 가장 중요한 부분이다. 이 화면은 파괴적 작업의 마지막 확인 자리이므로,
 * 서버가 보낸 사실을 조용히 버리거나, 그 사실에 대한 문장을 스스로 지어내서는 안 된다.
 */

import { LANG_KEYS, type LangCode } from '@rita-berenice/shared/config';

import { formatLang } from '../../util/translateUtils.js';

/**
 * 이 화면의 모든 문구를 하나의 `lang`으로 읽는다.
 *
 * 컴포넌트가 `useLanguage()`로 받은 값을 그대로 넘기므로, 이 화면은 사용자가 실제로 선택한 언어를 따른다.
 * 기본값을 특정 언어로 고정하지 않는 이유는, 그 기본값이 이 파일의 문구를 "번역된" 것으로 위장하기
 * 때문이다 — 실제로는 사용자의 선택을 무시하는 값이 된다.
 */
export type TermDeleteLang = LangCode | undefined;

/**
 * 서버가 보낸 `preview.warnings` / `preview.blocked` 한 줄을 어떻게 보여줄지 정한 결과.
 *
 * - `localized`: 이 화면이 모델링한 문장이라 선택한 언어로 보여줄 수 있다.
 * - `raw`: 이 화면이 모델링하지 않은 문장. **버리지 않는다.** 검토자가 서버가 실제로 보낸 사실을 보아야
 *   하며, 여기서 아는 것보다 더 말할 권한은 이 화면에 없다.
 */
export type ServerNoticePresentation = { kind: 'localized'; text: string } | { kind: 'raw'; text: string };

/** 서버가 문장 전체를 고정 문자열로 보내는 경우. */
const NOTHING_TO_DELETE = 'No term row exists for this Korean term in this character, so there is nothing to delete.';

/**
 * 이 화면이 모델링한 서버 알림 두 가지.
 *
 * 남은 개수를 정규식에서 읽어 **보여주기만** 한다. 판단에 쓰지 않으며, 형태가 조금이라도 다르면 일치하지
 * 않으므로 `raw`로 떨어져 원문이 그대로 보인다. 서버가 문장을 고치면 여기서는 조용히 숫자를 바꾸지 않고
 * 원문으로 빠진다.
 */
const ORPHAN_BLOCKER = /^(\d+) generated value\(s\) still contain the removed spelling\./;
const ORPHAN_CONFIRMED = /^(\d+) generated value\(s\) contain "(.+)"\. You confirmed/;

/**
 * 서버 알림 한 줄의 표시 형태를 결정한다.
 *
 * 결정적이다: 같은 줄은 언제나 같은 형태로 렌더링되고, 매핑되지 않은 줄은 언제나 `raw`가 된다.
 * `lang`은 번역된 알림의 언어일 뿐, **어떤 알림인지**를 정하는 데 쓰이지 않는다.
 */
export const localizeServerNotice = (line: string, lang?: TermDeleteLang): ServerNoticePresentation => {
  if (line === NOTHING_TO_DELETE) {
    return { kind: 'localized', text: formatLang(LANG_KEYS.TERM_DELETE_NO_TERM_ROW, undefined, lang) };
  }
  const confirmed = ORPHAN_CONFIRMED.exec(line);
  if (
    confirmed &&
    line === formatLang(LANG_KEYS.TERM_NOTICE_ORDINARY, { count: confirmed[1]!, spellings: confirmed[2]! }, 'eng')
  ) {
    return {
      kind: 'localized',
      text: formatLang(
        LANG_KEYS.TERM_DELETE_SERVER_ORDINARY_NOUN_OCCURRENCES,
        { count: confirmed[1]!, spellings: confirmed[2]! },
        lang,
      ),
    };
  }
  const blocker = ORPHAN_BLOCKER.exec(line);
  if (blocker && line === formatLang(LANG_KEYS.TERM_NOTICE_ORPHAN, { count: blocker[1]! }, 'eng')) {
    return {
      kind: 'localized',
      text: formatLang(LANG_KEYS.TERM_DELETE_SERVER_STALE_OCCURRENCES_BLOCKED, { count: blocker[1]! }, lang),
    };
  }
  return { kind: 'raw', text: line };
};

/**
 * 서버 알림 목록을 화면에 그릴 형태로 바꾼다.
 *
 * 구조화된 값과 원문 전체가 일치하는 단계 경고를 번역하고 서버 순서를 유지한다.
 */
export const presentServerNotices = (
  lines: readonly string[],
  lang?: TermDeleteLang,
  deletionNotices?: ReadonlyMap<string, { detail?: string }>,
): ServerNoticePresentation[] =>
  lines.flatMap((line): ServerNoticePresentation[] => {
    const notice = deletionNotices?.get(line);
    if (!notice) return [localizeServerNotice(line, lang)];
    return notice.detail ? [{ kind: 'localized', text: notice.detail }] : [];
  });

/** `raw` 알림에 붙는 라벨. 번역하지 않은 이유를 검토자에게 명시한다. */
export const serverNoticeRawLabel = (lang?: TermDeleteLang): string =>
  formatLang(LANG_KEYS.TERM_DELETE_SERVER_NOTICE_PREFIX, undefined, lang);
