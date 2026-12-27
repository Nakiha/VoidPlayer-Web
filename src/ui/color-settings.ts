import { getLocale, msg, onLanguageChange, t } from '../i18n.ts';
import type { ReviewSession } from '../session.ts';
import { savedStartupColorMode } from '../startup/decode-preferences.ts';
import { requireElement as $ } from './require-element.ts';
import { installChoiceMenu } from './choice-menu.ts';
import { updateColorFlow } from './color-flow.ts';

export function installColorSettings(session: ReviewSession, act: (action: () => unknown) => Promise<void>, signal: AbortSignal) {
  const dialog = $<HTMLDialogElement>('settings'), pane = $('settings-pane-performance');
  const colorButtons = [...pane.querySelectorAll<HTMLButtonElement>('[data-color-mode]')];
  const outputButtons = [...pane.querySelectorAll<HTMLButtonElement>('[data-color-target]')];
  const decoderButtons = [...pane.querySelectorAll<HTMLButtonElement>('[data-reference-decoder]')];
  const label = (count: number) => t(msg('player.frames', '{count, plural, other {# 帧}}'), { count });
  const depthMenu = installChoiceMenu('hardware-buffer-depth', () => [1, 2, 4, 8].map(n => ({ value: String(n), label: label(n) })), value => {
    const depth = Number(value) as 1 | 2 | 4 | 8;
    void act(() => session.setReferenceDecode({ ...session.getViewState().referenceDecode, depth })).finally(render);
  });
  const peakMenu = installChoiceMenu('hdr-source-peak', () => [1000, 2000, 4000, 10000].map(n => ({ value: String(n), label: n + ' nits' })), value => {
    const output = session.getViewState().colorOutput, peak = Number(value);
    const preview = { ...output.preview, sourcePeakNits: peak, hlgDisplayPeakNits: peak, hlgSystemGamma: 1.2 + .42 * Math.log10(peak / 1000) };
    void act(() => session.setColorOutput({ ...output, preview })).finally(render);
  });
  function bind(buttons: HTMLButtonElement[], select: (data: DOMStringMap) => Promise<unknown>) {
    for (const button of buttons) button.addEventListener('click', () => {
      if (!session.getViewState().busy) void act(() => select(button.dataset)).finally(render);
    }, { signal });
  }
  bind(colorButtons, data => session.setColorMode(data.colorMode as 'reference' | 'browser'));
  bind(outputButtons, data => session.setColorOutput({ ...session.getViewState().colorOutput, target: data.colorTarget as 'sdr' | 'hdr' }));
  bind(decoderButtons, data => session.setReferenceDecode({
    ...session.getViewState().referenceDecode, decoder: data.referenceDecoder as 'hardware' | 'software',
  }));

  let flowKey = '';
  function render() {
    if (signal.aborted || !dialog.open || pane.hidden) return;
    const state = session.getViewState(), mode = state.colorMode ?? savedStartupColorMode, decoder = state.referenceDecode.decoder;
    const update = (buttons: HTMLButtonElement[], key: string, value: string) => {
      for (const button of buttons) {
        button.setAttribute('aria-pressed', String(button.dataset[key] === value));
        button.setAttribute('aria-disabled', String(state.busy));
      }
    };
    update(colorButtons, 'colorMode', mode);
    update(decoderButtons, 'referenceDecoder', decoder);
    update(outputButtons, 'colorTarget', state.colorOutput.target);
    $('reference-decode-settings').hidden = mode !== 'reference';
    $('hardware-depth-row').hidden = mode !== 'reference' || decoder !== 'hardware';
    depthMenu.sync(String(state.referenceDecode.depth), label(state.referenceDecode.depth), !state.busy);
    $('color-mode').setAttribute('aria-busy', String(state.busy));
    $('hdr-source-peak-row').hidden = state.colorOutput.target !== 'hdr';
    const peak = state.colorOutput.preview.sourcePeakNits;
    peakMenu.sync(String(peak), peak + ' nits', !state.busy);
    const fallback = state.colorOutput.target === 'hdr' && state.tracks.some(track => track.presentation?.actualTarget !== 'hdr');
    const nativeBlocked = state.tracks.some(track => track.presentation?.fallbackReason?.startsWith('browser-hdr-'));
    $('color-output-description').textContent = nativeBlocked
      ? t(msg('colorOutput.browserPreview', '浏览器未开放原生 HDR 浮点转换，当前使用 SDR 预览；可切换默认色彩输出 HDR'))
      : fallback ? t(msg('colorOutput.fallbackDescription', '当前环境使用 SDR 预览；HDR 显示目标已保留')) : '';
    const key = `${getLocale()}/${mode}/${decoder}`;
    if (key === flowKey) return;
    flowKey = key;
    updateColorFlow($('color-flow-diagram'), mode, decoder);
    $('color-mode-description').textContent = mode === 'browser'
      ? t(msg('player.softwareFallbackIsAnApproximationColorsMay', '软件回退仅近似匹配，颜色可能与原生帧不同'))
      : decoder === 'hardware' ? t(msg('player.fallsBackToSoftwareIfFirstFrame', '首帧核对失败则改用软件解码；读回帧有额外开销'))
        : t(msg('player.preservesOriginalFramePrecisionWithConsistentConversion', '保留原始帧精度，按统一规则转换；HDR 使用明确参数映射'));
  }
  const unsubscribe = session.subscribe(render);
  dialog.addEventListener('settings-pane-change', render, { signal });
  onLanguageChange(() => { flowKey = ''; render(); }, signal);
  signal.addEventListener('abort', () => {
    unsubscribe();
    depthMenu.dispose();
    peakMenu.dispose();
  }, { once: true });
}
