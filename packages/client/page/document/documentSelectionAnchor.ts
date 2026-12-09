export function getSelectionViewport() {
  const viewport = window.visualViewport;
  return new DOMRect(
    viewport?.offsetLeft ?? 0,
    viewport?.offsetTop ?? 0,
    viewport?.width ?? window.innerWidth,
    viewport?.height ?? window.innerHeight,
  );
}

/** Measures the visible portion of a textarea selection. */
export function measureTextareaSelection(textarea: HTMLTextAreaElement): DOMRect | undefined {
  const { selectionStart, selectionEnd, value } = textarea;
  if (selectionStart === selectionEnd) return undefined;

  const style = getComputedStyle(textarea);
  const mirror = document.createElement('div');
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingRight = parseFloat(style.paddingRight) || 0;
  const paddingTop = parseFloat(style.paddingTop) || 0;
  const paddingBottom = parseFloat(style.paddingBottom) || 0;
  Object.assign(mirror.style, {
    position: 'fixed',
    left: '-100000px',
    top: '0',
    visibility: 'hidden',
    boxSizing: 'content-box',
    width: `${Math.max(0, textarea.clientWidth - paddingLeft - paddingRight)}px`,
    padding: '0',
    border: '0',
    margin: '0',
    font: style.font,
    fontKerning: style.fontKerning,
    fontVariant: style.fontVariant,
    fontFeatureSettings: style.fontFeatureSettings,
    fontVariationSettings: style.fontVariationSettings,
    letterSpacing: style.letterSpacing,
    lineHeight: style.lineHeight,
    wordSpacing: style.wordSpacing,
    textAlign: style.textAlign,
    direction: style.direction,
    textTransform: style.textTransform,
    textIndent: style.textIndent,
    whiteSpace: style.whiteSpace,
    overflowWrap: style.overflowWrap,
    wordBreak: style.wordBreak,
    tabSize: style.tabSize,
  });
  const text = document.createTextNode(value);
  mirror.append(text);
  document.body.append(mirror);
  try {
    const range = document.createRange();
    range.setStart(text, selectionStart);
    range.setEnd(text, selectionEnd);
    const rects = Array.from(range.getClientRects());
    const box = textarea.getBoundingClientRect();
    const originLeft = box.left + (parseFloat(style.borderLeftWidth) || 0) + paddingLeft;
    const originTop = box.top + (parseFloat(style.borderTopWidth) || 0) + paddingTop;
    const viewport = getSelectionViewport();
    const viewportLeft = Math.max(viewport.left, originLeft);
    const viewportTop = Math.max(viewport.top, originTop);
    const viewportRight = Math.min(
      viewport.right,
      box.left + (parseFloat(style.borderLeftWidth) || 0) + textarea.clientWidth - paddingRight,
    );
    const viewportBottom = Math.min(
      viewport.bottom,
      box.top + (parseFloat(style.borderTopWidth) || 0) + textarea.clientHeight - paddingBottom,
    );
    const mirrorBox = mirror.getBoundingClientRect();
    const newlineOnly = /^[\r\n]+$/.test(value.slice(selectionStart, selectionEnd));
    const visibleRects: DOMRect[] = [];
    for (const rect of rects) {
      if ((!rect.width || !rect.height) && !newlineOnly) continue;
      const left = originLeft + rect.left - mirrorBox.left - textarea.scrollLeft;
      const top = originTop + rect.top - mirrorBox.top - textarea.scrollTop;
      const clippedLeft = Math.max(left, viewportLeft);
      const clippedTop = Math.max(top, viewportTop);
      const right = Math.min(left + (newlineOnly ? Math.max(1, rect.width) : rect.width), viewportRight);
      const bottom = Math.min(top + rect.height, viewportBottom);
      if (right > clippedLeft && bottom > clippedTop)
        visibleRects.push(new DOMRect(clippedLeft, clippedTop, right - clippedLeft, bottom - clippedTop));
    }
    if (!visibleRects.length) return undefined;
    const left = Math.min(...visibleRects.map((rect) => rect.left));
    const top = Math.min(...visibleRects.map((rect) => rect.top));
    const right = Math.max(...visibleRects.map((rect) => rect.right));
    const bottom = Math.max(...visibleRects.map((rect) => rect.bottom));
    return new DOMRect(left, top, right - left, bottom - top);
  } finally {
    mirror.remove();
  }
}
