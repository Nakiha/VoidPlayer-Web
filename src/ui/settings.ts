import type { ToastStack } from './toast.ts';
import type { ViewportTrace } from './viewport-trace.ts';
import type { Viewport, WheelBehavior } from '../../shared/presentation/viewport.ts';
import { MAX_WASM_DECODE_COUNT, setVvcFrameContextCount, setVvcThreadCount, setWasmThreadMode,
  vvcFrameContextCount, vvcThreadCount, wasmThreadMode, type WasmThreadMode } from '../media/policy/wasm-threads.ts';
import { t, onLanguageChange, msg } from '../i18n.ts';
import { settingsPanes } from './settings-shell.ts';
import type { ReviewSession } from '../session.ts';
import { installColorSettings } from './color-settings.ts';
import { requireElement as $ } from './require-element.ts';
import { chartHoverStyle, setChartHoverStyle, CHART_HOVER_STYLE_EVENT, type ChartHoverStyle } from './chart-hover-style.ts';
import { audioPlaybackBehavior, setAudioPlaybackBehavior, AUDIO_BEHAVIOR_EVENT, type AudioPlaybackBehavior } from './audio-preference.ts';
import { analysisConcurrency, setAnalysisConcurrency, ANALYSIS_CONCURRENCY_EVENT } from './analysis/concurrency.ts';
import { MAX_ANALYSIS_CONCURRENCY } from '../../shared/analysis/bitstream/task-pool.ts';
import { installChoiceMenu } from './choice-menu.ts';
import { installSourceScrollbar } from './source-scrollbar.ts';
import { FileHandleError, handleKey, pickVideoFiles, restoreHandleFile, saveFileHandle, supportsFileHandles } from '../services/file-handles.ts';
import { installBrowserCaches } from './browser-caches.ts';

/** One persistent window, with independent scrolling panes and one close/focus lifecycle. */
export function installSettings({ toasts, session, viewport, act, showError, wheelBehavior, setWheel }: {
  toasts: ToastStack;
  session: ReviewSession;
  viewport: Viewport;
  act(action: () => unknown): Promise<void>;
  showError(error: unknown): void;
  wheelBehavior(): WheelBehavior;
  setWheel(next: WheelBehavior): void;
}) {
  const dialog = $<HTMLDialogElement>('settings');
  const trigger = $<HTMLButtonElement>('settings-open');
  const close = $<HTMLButtonElement>('settings-close');
  const tabs = [...dialog.querySelectorAll<HTMLButtonElement>('[data-settings-pane]')];
  const life = new AbortController();
  installBrowserCaches(life.signal, toasts);
  installColorSettings(session, act, life.signal);
  let trace: ViewportTrace | undefined;
  let loadingLogs = false;
  let removeLogPanel: (() => void) | undefined;
  async function showLogs() {
    if (loadingLogs || removeLogPanel) return;
    loadingLogs = true;
    const host = $('diagnostic-logs');
    host.setAttribute('aria-busy', 'true');
    try {
      const { installLogPanel, installViewportTrace } = await import('./logging/panel.ts');
      if (life.signal.aborted || !dialog.open || selected !== 'logs') return;
      removeLogPanel = installLogPanel(host, toasts);
      trace = installViewportTrace(session, viewport, wheelBehavior, dismiss, life.signal);
    } catch (error) {
      if (!life.signal.aborted && dialog.open && selected === 'logs') showError(error);
    } finally {
      loadingLogs = false;
      host.removeAttribute('aria-busy');
    }
  }
  life.signal.addEventListener('abort', () => removeLogPanel?.(), { once: true });
  const fileAccess = document.getElementById('local-file-access-try') as HTMLButtonElement;
  let dismissFileResult: (() => void) | undefined;
  fileAccess.addEventListener('click', async () => {
    dismissFileResult?.();
    if (!supportsFileHandles()) {
      dismissFileResult = toasts.show(() => t(msg('fileAccess.unsupported', '当前浏览器未提供持久文件访问能力，本地视频按一次性文件打开')));
      return;
    }
    fileAccess.disabled = true;
    try {
      const files = await pickVideoFiles(false);
      if (!files?.length) {
        if (!life.signal.aborted) dismissFileResult = toasts.show(() => t(msg('fileAccess.cancelled', '已取消选择，可以再次尝试')));
        return;
      }
      const { file, handle } = files[0], key = handleKey(file);
      await saveFileHandle(key, handle, file);
      await restoreHandleFile(key, undefined, false);
      if (!life.signal.aborted) dismissFileResult = toasts.show(() => t(msg('fileAccess.success', '已验证文件访问和句柄保存，刷新后仍需浏览器允许读取；曾拒绝时可以重新尝试')));
    } catch (error) {
      if (!life.signal.aborted) dismissFileResult = toasts.show(() => t(msg('fileAccess.failed', '未能取得或保存文件访问权限，请检查浏览器的网站权限后重试')), { kind: 'error', durationMs: 5000 });
      if (!(error instanceof FileHandleError)) console.warn('Local file access check failed', error);
    } finally {
      if (!life.signal.aborted) fileAccess.disabled = false;
    }
  }, { signal: life.signal });
  const scrollbar = installSourceScrollbar(document.getElementById('settings-pane-appearance')!, document.getElementById('settings-scrollbar')!, document.getElementById('settings-scrollbar-thumb')!, life.signal);
  const contentChanges = new MutationObserver(scrollbar.update);
  for (const pane of dialog.querySelectorAll('[role=tabpanel]')) contentChanges.observe(pane, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
  life.signal.addEventListener('abort', () => contentChanges.disconnect(), { once: true });
  const hoverChoices = () => [
    { value: 'separate', label: t(msg('settings.chartHoverSeparate', '各图独立显示')) },
    { value: 'combined', label: t(msg('settings.chartHoverCombined', '合并显示')) },
  ];
  const hoverMenu = installChoiceMenu('chart-hover-style', hoverChoices, value => setChartHoverStyle(value as ChartHoverStyle));
  const syncHoverMenu = () => hoverMenu.sync(chartHoverStyle(), hoverChoices().find(choice => choice.value === chartHoverStyle())!.label, true);
  window.addEventListener(CHART_HOVER_STYLE_EVENT, syncHoverMenu, { signal: life.signal });
  onLanguageChange(syncHoverMenu, life.signal); syncHoverMenu();
  life.signal.addEventListener('abort', () => hoverMenu.dispose(), { once: true });
  const audioBehaviorChoices = () => [
    { value: 'remember', label: t(msg('settings.audioBehaviorRemember', '记住上次设置')) },
    { value: 'off', label: t(msg('settings.audioBehaviorOff', '默认关闭')) },
    { value: 'on', label: t(msg('settings.audioBehaviorOn', '默认开启')) },
  ] satisfies { value: AudioPlaybackBehavior; label: string }[];
  const audioBehaviorMenu = installChoiceMenu('audio-playback-behavior', audioBehaviorChoices,
    value => setAudioPlaybackBehavior(value as AudioPlaybackBehavior));
  const syncAudioBehaviorMenu = () => {
    const mode = audioPlaybackBehavior();
    audioBehaviorMenu.sync(mode, audioBehaviorChoices().find(choice => choice.value === mode)!.label, true);
  };
  window.addEventListener(AUDIO_BEHAVIOR_EVENT, syncAudioBehaviorMenu, { signal: life.signal });
  onLanguageChange(syncAudioBehaviorMenu, life.signal); syncAudioBehaviorMenu();
  life.signal.addEventListener('abort', () => audioBehaviorMenu.dispose(), { once: true });
  const wheelChoices = () => [
    { value: 'auto', label: t(msg('settings.wheelAuto', '自动')) },
    { value: 'pan', label: t(msg('settings.wheelPan', '始终平移')) },
    { value: 'vertical-zoom', label: t(msg('settings.wheelVerticalZoom', '竖向滚动缩放')) },
  ] satisfies { value: WheelBehavior; label: string }[];
  const wheelMenu = installChoiceMenu('viewport-wheel-behavior', wheelChoices, value => {
    setWheel(value as WheelBehavior);
    syncWheelMenu();
  });
  function syncWheelMenu() { wheelMenu.sync(wheelBehavior(), wheelChoices().find(c => c.value === wheelBehavior())!.label, true); }
  syncWheelMenu();
  onLanguageChange(syncWheelMenu, life.signal);
  life.signal.addEventListener('abort', () => wheelMenu.dispose(), { once: true });
  const concurrencyChoices = () => Array.from({ length: MAX_ANALYSIS_CONCURRENCY }, (_, i) => ({ value: String(i + 1),
    label: t(msg('settings.analysisConcurrencyCount', '{count, plural, other {# 路}}'), { count: i + 1 }) }));
  const concurrencyMenu = installChoiceMenu('analysis-concurrency', concurrencyChoices, value => setAnalysisConcurrency(Number(value)));
  const syncConcurrencyMenu = () => concurrencyMenu.sync(String(analysisConcurrency()), concurrencyChoices().find(c => Number(c.value) === analysisConcurrency())!.label, true);
  window.addEventListener(ANALYSIS_CONCURRENCY_EVENT, syncConcurrencyMenu, { signal: life.signal });
  onLanguageChange(syncConcurrencyMenu, life.signal); syncConcurrencyMenu();
  life.signal.addEventListener('abort', () => concurrencyMenu.dispose(), { once: true });
  const wasmChoices = () => [
    { value: 'auto', label: t(msg('settings.wasmThreadsAuto', '自动')) },
    { value: 'auto-grow', label: t(msg('settings.wasmThreadsAutoGrow', '自动扩容')) },
    { value: 'manual', label: t(msg('settings.wasmThreadsManual', '手动')) },
    { value: 'single-thread', label: t(msg('settings.wasmThreadsSingle', '单线程')) },
  ];
  const wasmMenu = installChoiceMenu('wasm-thread-mode', wasmChoices, value => { setWasmThreadMode(value as WasmThreadMode); syncWasmMenu(); });
  const manualSettings = document.getElementById('vvc-manual-settings')!;
  const vvcTuning = [
    { input: document.getElementById('vvc-thread-mode') as HTMLInputElement, read: vvcThreadCount, write: setVvcThreadCount },
    { input: document.getElementById('vvc-frame-contexts') as HTMLInputElement, read: vvcFrameContextCount, write: setVvcFrameContextCount },
  ];
  for (const { input, read, write } of vvcTuning) {
    input.max = String(MAX_WASM_DECODE_COUNT);
    input.value = String(read() || '');
    input.addEventListener('change', () => {
      if (input.validity.valid) write(input.value === '' ? '' : String(input.valueAsNumber));
      input.value = String(read() || '');
    }, { signal: life.signal });
  }
  function syncWasmMenu() {
    const mode = wasmThreadMode();
    wasmMenu.sync(mode, wasmChoices().find(choice => choice.value === mode)!.label, true);
    manualSettings.hidden = mode !== 'manual';
    for (const { input } of vvcTuning) input.placeholder = t(msg('settings.wasmThreadsAuto', '自动'));
  }
  onLanguageChange(syncWasmMenu, life.signal);
  syncWasmMenu();
  life.signal.addEventListener('abort', () => wasmMenu.dispose(), { once: true });
  const narrow = matchMedia('(max-width: 600px)');
  const revealTab = () => {
    if (narrow.matches && dialog.open) dialog.querySelector('[role=tab][aria-selected=true]')!.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  };
  const orientation = () => {
    dialog.querySelector('[role=tablist]')!.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical');
    revealTab();
  };
  narrow.addEventListener('change', orientation, { signal: life.signal }); orientation();
  let selected = 'appearance'; let returnFocus: HTMLElement | null = null;
  let closeEpoch = 0; let outsidePointer: number | null = null;
  function select(id: string, refresh = false) {
    if (id === 'logs') void showLogs();
    if (id === selected && !refresh) { revealTab(); return; }
    selected = id;
    document.getElementById('settings-current-title')!.textContent = settingsPanes().find(([key]) => key === id)![1];
    for (const [key] of settingsPanes()) {
      const active = key === id;
      const tab = document.getElementById(`settings-tab-${key}`)!;
      tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
      document.getElementById(`settings-pane-${key}`)!.hidden = !active;
    }
    scrollbar.setTarget(document.getElementById(`settings-pane-${id}`)!);
    revealTab();
    dialog.dispatchEvent(new CustomEvent('settings-pane-change', { detail: selected }));
  }
  onLanguageChange(() => { document.getElementById('settings-current-title')!.textContent = settingsPanes().find(([key]) => key === selected)![1]; }, life.signal);
  function open(invoker: HTMLElement | null = trigger) {
    // A native close event can still be queued when a background tab reopens.
    ++closeEpoch;
    delete dialog.dataset.closing;
    if (dialog.open) return;
    returnFocus = invoker;
    dialog.showModal(); trigger.setAttribute('aria-expanded', 'true'); select(selected, true);
    tabs.find(t => t.dataset.settingsPane === selected)!.focus({ preventScroll: true });
  }
  async function dismiss() {
    if (!dialog.open) return;
    const epoch = ++closeEpoch;
    dialog.dataset.closing = '';
    // Keep the modal (and backdrop) alive until the exit finishes. With reduced
    // motion there are no animations, so closing completes immediately.
    await Promise.allSettled(dialog.getAnimations().map(animation => animation.finished));
    if (epoch === closeEpoch && dialog.open) dialog.close();
  }
  const outside = (event: PointerEvent) => {
    const bounds = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom);
  };
  dialog.addEventListener('pointerdown', event => { outsidePointer = outside(event) ? event.pointerId : null; }, { signal: life.signal });
  dialog.addEventListener('pointerup', event => {
    if (outsidePointer === event.pointerId && outside(event)) void dismiss();
    outsidePointer = null;
  }, { signal: life.signal });
  dialog.addEventListener('pointercancel', () => { outsidePointer = null; }, { signal: life.signal });
  dialog.addEventListener('cancel', event => { event.preventDefault(); void dismiss(); }, { signal: life.signal });
  close.addEventListener('click', () => void dismiss(), { signal: life.signal });
  dialog.addEventListener('close', () => { if (dialog.open) return; ++closeEpoch; delete dialog.dataset.closing; outsidePointer = null; trigger.setAttribute('aria-expanded', 'false'); (returnFocus?.isConnected ? returnFocus : trigger).focus({ preventScroll: true }); }, { signal: life.signal });
  for (const tab of tabs) {
    tab.addEventListener('click', () => select(tab.dataset.settingsPane!), { signal: life.signal });
    tab.addEventListener('keydown', event => {
      if (!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const available = tabs.filter(tab => !tab.hidden);
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1 : (available.indexOf(tab) + (['ArrowDown','ArrowRight'].includes(event.key) ? 1 : -1) + available.length) % available.length;
      available[index].focus({ preventScroll: true }); available[index].click();
    }, { signal: life.signal });
  }
  return { open, syncWheelMenu, get trace() { return trace; }, openPane(id: string, invoker: HTMLElement | null = trigger) {
    if (!tabs.some(tab => !tab.hidden && tab.dataset.settingsPane === id)) throw new Error(t(msg("settings.unknownSettingsPage", "未知设置页面")));
    if (dialog.open) select(id); else selected = id;
    open(invoker); tabs.find(t => t.dataset.settingsPane === id)!.focus({ preventScroll: true });
  }, close: dismiss, dispose() { ++closeEpoch; life.abort(); dialog.close(); } };
}
