import { useEffect } from 'react';

/** Match the browser's textarea wrapping to find the active end of its selection. */
const measureCaret = (field: HTMLTextAreaElement): { top: number; height: number } => {
  const styles = getComputedStyle(field);
  const mirror = document.createElement('div');
  Object.assign(mirror.style, {
    position: 'absolute',
    visibility: 'hidden',
    pointerEvents: 'none',
    top: '0',
    left: '-10000px',
    boxSizing: 'border-box',
    width: `${field.clientWidth}px`,
    padding: styles.padding,
    font: styles.font,
    letterSpacing: styles.letterSpacing,
    lineHeight: styles.lineHeight,
    textIndent: styles.textIndent,
    tabSize: styles.tabSize,
    whiteSpace: field.wrap === 'off' ? 'pre' : 'pre-wrap',
    overflowWrap: 'break-word',
  });
  const caret = document.createElement('span');
  const index = field.selectionDirection === 'backward' ? field.selectionStart : field.selectionEnd;
  mirror.append(document.createTextNode(field.value.slice(0, index)), caret);
  caret.textContent = field.value.slice(index) || '\u200b';
  document.body.append(mirror);
  const top =
    (caret.getClientRects()[0]?.top ?? mirror.getBoundingClientRect().top) - mirror.getBoundingClientRect().top;
  const height = Number.parseFloat(styles.lineHeight) || Number.parseFloat(styles.fontSize) * 1.2;
  mirror.remove();
  return { top, height };
};

export const useChatTurnEditorViewport = () => {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let previousHeight = viewport.height;
    const findActiveEditor = () => {
      const field = document.activeElement;
      return field instanceof HTMLTextAreaElement &&
        field.closest('.chat-turn-editor') &&
        matchMedia('(pointer: coarse), (max-width: 899px)').matches
        ? field
        : undefined;
    };

    const revealCaret = () => {
      if (!findActiveEditor()) return;
      clearTimeout(timer);
      // Let the controlled textarea and the layout respond to the input or viewport event first.
      timer = setTimeout(() => {
        const field = findActiveEditor();
        if (!field || viewport.scale !== 1) return;
        const { top, height } = measureCaret(field);
        if (top < field.scrollTop) field.scrollTop = top;
        else if (top + height > field.scrollTop + field.clientHeight)
          field.scrollTop = top + height - field.clientHeight;

        const scroller = field.closest<HTMLElement>('[data-virtuoso-scroller]');
        if (!scroller) return;
        const fieldBounds = field.getBoundingClientRect();
        const bounds = scroller.getBoundingClientRect();
        const min = Math.max(bounds.top, viewport.offsetTop) + 8;
        const max = Math.min(bounds.bottom, viewport.offsetTop + viewport.height) - 8;
        const caretTop = fieldBounds.top + field.clientTop + top - field.scrollTop;
        if (caretTop < min) scroller.scrollTop -= min - caretTop;
        else if (caretTop + height > max) scroller.scrollTop += caretTop + height - max;
      }, 32);
    };

    const handleResize = () => {
      if (viewport.height < previousHeight) revealCaret();
      previousHeight = viewport.height;
    };

    document.addEventListener('focusin', revealCaret);
    document.addEventListener('selectionchange', revealCaret, true);
    document.addEventListener('input', revealCaret);
    document.addEventListener('select', revealCaret, true);
    viewport.addEventListener('resize', handleResize);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('focusin', revealCaret);
      document.removeEventListener('selectionchange', revealCaret, true);
      document.removeEventListener('input', revealCaret);
      document.removeEventListener('select', revealCaret, true);
      viewport.removeEventListener('resize', handleResize);
    };
  }, []);
};
