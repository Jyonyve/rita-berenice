import assert from 'node:assert/strict';
import test from 'node:test';
import type { Theme } from '@mui/material';
import { darkPalette, lightPalette } from './colors.js';
import { getTheme, overlaySurfaceBlur } from './globalStyle.js';
import { mobileVisualViewportDialogSx } from './mobileDialogStyles.js';
import { getImageViewerPaperSx } from './imageViewerStyles.js';

const dialogPaper = (mode: 'light' | 'dark') =>
  getTheme(mode).components?.MuiDialog?.styleOverrides?.paper as unknown as Record<string, unknown>;

const dialogBackdrop = (mode: 'light' | 'dark') =>
  (getTheme(mode).components?.MuiDialog?.styleOverrides as unknown as Record<string, unknown> | undefined)
    ?.backdrop as Record<string, unknown>;

const menuPaper = (mode: 'light' | 'dark') =>
  getTheme(mode).components?.MuiMenu?.styleOverrides?.paper as unknown as Record<string, unknown>;

const popoverPaper = (mode: 'light' | 'dark') =>
  getTheme(mode).components?.MuiPopover?.styleOverrides?.paper as unknown as Record<string, unknown>;

const palettePaper = (mode: 'light' | 'dark') =>
  mode === 'dark' ? darkPalette.background.paper : lightPalette.background.paper;

const surfaceKeys = ['backgroundColor', 'backgroundImage', 'backdropFilter', 'WebkitBackdropFilter'];

const resolveMobileDialogSx = (mode: 'light' | 'dark') => {
  const theme = getTheme(mode);
  const mobile = (mobileVisualViewportDialogSx as unknown as (theme: Theme) => Record<string, unknown>)(theme);
  return mobile[`${theme.breakpoints.down('md')}, (pointer: coarse)`] as Record<string, unknown>;
};

const imageViewerPaper = (mode: 'light' | 'dark') =>
  getImageViewerPaperSx(getTheme(mode)) as unknown as Record<string, unknown>;

const parseRgba = (value: string) => {
  const match = /rgba\(\s*([0-9]+)\s*,\s*([0-9]+)\s*,\s*([0-9]+)\s*,\s*([0-9.]+)\s*\)/.exec(value);

  assert.ok(match, `expected an rgba color, received ${value}`);
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: Number(match[4]) };
};

test('global dialog paper reuses the palette paper RGB in both color modes', () => {
  for (const mode of ['light', 'dark'] as const) {
    const paper = parseRgba(dialogPaper(mode).backgroundColor as string);
    const palette = parseRgba(palettePaper(mode));

    assert.deepEqual(
      { r: paper.r, g: paper.g, b: paper.b },
      { r: palette.r, g: palette.g, b: palette.b },
      `${mode}: dialog paper must keep the palette paper RGB base`,
    );
    assert.equal(dialogPaper(mode).backgroundImage, 'none');
  }
});

test('global dialog paper stays translucent but more readable than the palette base', () => {
  for (const mode of ['light', 'dark'] as const) {
    const baseAlpha = parseRgba(palettePaper(mode)).a;
    const paperAlpha = parseRgba(dialogPaper(mode).backgroundColor as string).a;

    assert.ok(paperAlpha > baseAlpha, `${mode}: dialog paper must raise opacity above the ${baseAlpha} palette base`);
    assert.ok(paperAlpha < 0.9, `${mode}: dialog paper must stay translucent, not solid`);
  }
});

test('global dialog paper surface is distinct per color mode', () => {
  assert.notEqual(dialogPaper('light').backgroundColor, dialogPaper('dark').backgroundColor);
});

test('global menu and popover paper reuse the palette paper RGB in both color modes', () => {
  for (const mode of ['light', 'dark'] as const) {
    const palette = parseRgba(palettePaper(mode));

    for (const [name, paper] of [
      ['menu', menuPaper(mode)],
      ['popover', popoverPaper(mode)],
    ] as const) {
      const surface = parseRgba(paper.backgroundColor as string);

      assert.deepEqual(
        { r: surface.r, g: surface.g, b: surface.b },
        { r: palette.r, g: palette.g, b: palette.b },
        `${mode}: ${name} paper must keep the palette paper RGB base`,
      );
      assert.equal(paper.backgroundImage, 'none');
    }
  }
});

test('global menu and popover paper stay translucent but more readable than the palette base', () => {
  for (const mode of ['light', 'dark'] as const) {
    const baseAlpha = parseRgba(palettePaper(mode)).a;

    for (const [name, paper] of [
      ['menu', menuPaper(mode)],
      ['popover', popoverPaper(mode)],
    ] as const) {
      const surfaceAlpha = parseRgba(paper.backgroundColor as string).a;

      assert.ok(
        surfaceAlpha > baseAlpha,
        `${mode}: ${name} paper must raise opacity above the ${baseAlpha} palette base`,
      );
      assert.ok(surfaceAlpha < 0.9, `${mode}: ${name} paper must stay translucent, not solid`);
    }
  }
});

test('global menu and popover paper surface is distinct per color mode', () => {
  assert.notEqual(menuPaper('light').backgroundColor, menuPaper('dark').backgroundColor);
  assert.notEqual(popoverPaper('light').backgroundColor, popoverPaper('dark').backgroundColor);
});

test('dialog backdrop carries the shared modest blur while the dialog paper stays blur-free', () => {
  const modestBlur = /^blur\(([0-9]+)px\)$/;

  for (const mode of ['light', 'dark'] as const) {
    const backdrop = dialogBackdrop(mode);
    const match = modestBlur.exec(backdrop.backdropFilter as string);

    assert.ok(match, `${mode}: dialog backdrop must define a px backdrop blur`);
    assert.ok(Number(match[1]) > 0 && Number(match[1]) <= 8, `${mode}: dialog backdrop blur must stay modest`);
    assert.equal(
      backdrop.WebkitBackdropFilter,
      backdrop.backdropFilter,
      `${mode}: dialog backdrop must mirror backdropFilter for WebKit`,
    );

    assert.equal(
      dialogPaper(mode).backdropFilter,
      undefined,
      `${mode}: dialog paper must not carry its own blur (the backdrop owns it)`,
    );
    assert.equal(dialogPaper(mode).WebkitBackdropFilter, undefined);
  }
});

test('menu and popover papers keep the shared modest blur', () => {
  const modestBlur = /^blur\(([0-9]+)px\)$/;

  for (const mode of ['light', 'dark'] as const) {
    for (const [name, paper] of [
      ['menu', menuPaper(mode)],
      ['popover', popoverPaper(mode)],
    ] as const) {
      const backdropFilter = paper.backdropFilter as string;
      const match = modestBlur.exec(backdropFilter);

      assert.ok(match, `${mode}: ${name} paper must define a px backdrop blur, received ${backdropFilter}`);
      assert.ok(Number(match[1]) > 0 && Number(match[1]) <= 8, `${mode}: ${name} paper blur must stay modest`);
      assert.equal(paper.WebkitBackdropFilter, backdropFilter, `${mode}: ${name} paper must mirror backdropFilter`);
    }
  }
});

test('shared overlay blur is a single breakpoint-independent constant', () => {
  assert.equal(overlaySurfaceBlur, 'blur(6px)');
});

test('dialog paper surface is not breakpoint-specific', () => {
  for (const mode of ['light', 'dark'] as const) {
    for (const [key, value] of Object.entries(dialogPaper(mode))) {
      assert.ok(!key.startsWith('@media'), `${mode}: dialog paper must not define breakpoint rules`);
      assert.equal(typeof value, 'string', `${mode}: dialog paper ${key} must be a static value`);
    }
  }
});

test('mobile dialog sx stays sizing/viewport-only with no separate surface', () => {
  for (const mode of ['light', 'dark'] as const) {
    const theme = getTheme(mode);
    const sx = (mobileVisualViewportDialogSx as unknown as (theme: Theme) => Record<string, unknown>)(theme);
    const condition = `${theme.breakpoints.down('md')}, (pointer: coarse)`;
    assert.deepEqual(Object.keys(sx), [condition], `${mode}: viewport sizing must apply at md and on coarse pointers`);
    const mobile = resolveMobileDialogSx(mode);

    assert.ok(mobile, `${mode}: expected a mobile breakpoint block`);
    for (const key of surfaceKeys) {
      assert.equal(mobile[key], undefined, `${mode}: mobile dialog sx must not set ${key}`);
    }

    const paper = mobile['& .MuiDialog-paper'] as Record<string, unknown>;

    assert.ok(paper, `${mode}: expected mobile dialog paper sizing`);
    assert.deepEqual(
      Object.keys(paper).sort(),
      ['margin', 'maxHeight', 'width'],
      `${mode}: mobile dialog paper must only size the paper`,
    );
    for (const key of surfaceKeys) {
      assert.equal(paper[key], undefined, `${mode}: mobile dialog paper must not set ${key}`);
    }
  }
});

test('image viewer paper drops its surface entirely in both color modes', () => {
  for (const mode of ['light', 'dark'] as const) {
    const viewer = imageViewerPaper(mode);

    assert.equal(viewer.backgroundColor, 'transparent', `${mode}: image viewer paper must have no fill`);
    assert.equal(viewer.backgroundImage, 'none', `${mode}: image viewer paper must not add a background image`);
    assert.equal(viewer.boxShadow, 'none', `${mode}: image viewer paper must not cast a paper shadow`);
    assert.equal(viewer.backdropFilter, undefined, `${mode}: image viewer paper must not add its own blur`);
    assert.equal(viewer.WebkitBackdropFilter, undefined, `${mode}: image viewer paper must not add WebKit blur`);
  }
});

test('image viewer paper keeps only padding-free centering and sizing', () => {
  for (const mode of ['light', 'dark'] as const) {
    const viewer = imageViewerPaper(mode);

    assert.equal(viewer.p, 0, `${mode}: image viewer paper must not pad the portrait`);
    assert.equal(viewer.display, 'flex', `${mode}: image viewer paper must stay a centering flex box`);
    assert.equal(viewer.alignItems, 'center', `${mode}: image viewer paper must center vertically`);
    assert.equal(viewer.justifyContent, 'center', `${mode}: image viewer paper must center horizontally`);
    assert.equal(viewer.maxWidth, 'unset', `${mode}: image viewer paper must not cap its width`);
    assert.equal(viewer.maxHeight, '90vh', `${mode}: image viewer paper must cap its height`);
    assert.equal(viewer.overflow, 'visible', `${mode}: image viewer paper must keep the close control visible`);
  }
});

test('image viewer adds no paper fill while common dialog alphas stay unchanged', () => {
  for (const mode of ['light', 'dark'] as const) {
    const dialogAlpha = parseRgba(dialogPaper(mode).backgroundColor as string).a;

    assert.equal(dialogAlpha, mode === 'light' ? 0.82 : 0.72, `${mode}: common dialog alpha must stay unchanged`);
    assert.equal(
      imageViewerPaper(mode).backgroundColor,
      'transparent',
      `${mode}: image viewer paper must not add a visible fill`,
    );
  }
});

test('coarse pointer editing inputs have a 16px minimum without changing desktop defaults', () => {
  const components = getTheme('light').components!;
  const textField = components.MuiTextField!.styleOverrides!.root as Record<string, any>;
  const input = textField['& .MuiInputBase-input'];
  assert.equal(input['@media (pointer: coarse)'].fontSize, 'max(16px, 1em, 1rem)');
  assert.equal(input.fontSize, getTheme('light').typography.body2.fontSize);
  const base = components.MuiInputBase!.styleOverrides!.input as Record<string, any>;
  assert.equal(base['@media (pointer: coarse)'].fontSize, 'max(16px, 1em, 1rem)');
});

test('landscape layout reduces main and paper padding', () => {
  const theme = getTheme('light');
  const styles = theme.components!.MuiCssBaseline!.styleOverrides as Record<string, any>;
  assert.equal(styles.main['@media (orientation: landscape) and (min-width: 900px)'].padding, theme.spacing(1));
  assert.equal(styles['.paper']['@media (orientation: landscape)'].padding, theme.spacing(1));
  assert.equal(styles.main.padding, theme.spacing(2));
});
