import { diagnosticMessage } from '../diagnostic-message.ts';
import { localOnly } from '../../services/build-profile.ts';
import { mountLocalizedShell } from '../localized-shell.ts';
import { t, th, onLanguageChange, formatDate, msg } from '../../i18n.ts';
import { logPreview } from '../../logging/preview.ts';
import { installChoiceMenu } from '../choice-menu.ts';
import { icon } from '../icons.ts';
import type { ToastStack } from '../toast.ts';
import { exportLog, getLogSessions, log, sessionLog, traceOperation, withLogDescription, LOG_DESCRIPTION_LIMIT } from '../../logging/log.ts';

export { installViewportTrace } from '../viewport-trace.ts';

export function installLogPanel(container: HTMLElement, toasts: ToastStack) {
  const dialog = document.getElementById('settings') as HTMLDialogElement;
  const pane = document.getElementById('settings-pane-logs')!;
  const panel = document.createElement('div'); panel.className = 'log-panel';
  const stopPanelLanguage = mountLocalizedShell(panel, () => {
    const tip = [th(msg("logPanel.keepsTheLast3SessionsLocallyFor", "本机保留最近 3 次会话最长 7 天")), th(msg("logPanel.logsIncludeDeviceInformationFilenamesActionsAnd", "日志包含设备信息、文件名、操作记录及你填写的问题描述不含视频或标注正文")), ...(localOnly ? [] : [th(msg("logPanel.sentToTheCurrentServerOnlyWhen", "仅点击“发送日志”后才发送到当前服务器"))])].join("\n");
    const previous = th(msg("logPanel.previousPage", "上一页")), next = th(msg("savedWorkspaces.nextPage", "下一页"));
    const copy = th(msg("logPanel.copyLogs", "复制日志"));
    return `<div class="settings-section"><h4 class="settings-section-title">${localOnly ? th(msg("logPanel.localLogs", "本地日志")) : th(msg("logPanel.uploadLogs", "上传日志"))}<span class="section-title-info" role="img" tabindex="0" aria-label="${th(msg("logPanel.aboutLogs", "日志说明"))}" data-tooltip="${tip}">${icon('info')}</span></h4><div class="settings-card log-settings-card"><div class="log-session-row"><button type="button" id="log-session" class="settings-choice" aria-label="${th(msg("logPanel.logSession", "日志会话"))}"></button><div class="log-submit-row"><button type="button" data-action="download">${icon('download')}${th(msg("logPanel.downloadLogs", "下载日志"))}</button><button ${localOnly ? 'hidden' : ''} type="button" class="primary" data-action="upload">${icon('export')}${th(msg("logPanel.sendLogs", "发送日志"))}</button></div></div>
    <div class="log-description-field"><textarea id="log-description" class="settings-input" aria-label="${th(msg("logPanel.problemDescriptionOptional", "问题描述（选填）"))}" maxlength="${LOG_DESCRIPTION_LIMIT}" rows="1" placeholder="${th(msg("logPanel.reportDescriptionPlaceholder", "(可选) 填写日志下载/发送时的描述信息"))}" spellcheck="false"></textarea></div>
    </div><div class="log-feedback" hidden><p class="log-storage" role="status" hidden></p><p class="log-result" role="status" hidden></p></div>
    </div><section class="settings-section">
      <h4 class="settings-section-title">${th(msg('viewportTrace.title', '视口操作轨迹'))}</h4>
      <div class="settings-card log-settings-card viewport-trace-card">
        <div class="viewport-trace-summary"><span id="viewport-trace-status" role="status">${th(msg('viewportTrace.hint', '本地记录平移、缩放与帧间隔，最长 60 秒'))}</span>
          <small id="viewport-trace-interval" hidden></small></div>
        <div class="log-submit-row"><button id="viewport-trace-start" type="button">${icon('play')}${th(msg('viewportTrace.start', '开始录制'))}</button>
          <button id="viewport-trace-stop" type="button" hidden>${th(msg('viewportTrace.stop', '停止录制'))}</button>
          <button id="viewport-trace-download" type="button" disabled hidden>${icon('download')}${th(msg('viewportTrace.download', '下载轨迹'))}</button></div>
      </div>
    </section><section class="settings-section log-details"><h4 class="settings-section-title">${th(msg("logPanel.localLogs", "本地日志"))}</h4><section class="settings-card log-report" aria-label="${th(msg("logPanel.localLogs", "本地日志"))}"><header class="log-report-toolbar">
      <span class="log-preview-status" role="status"></span>
      <div class="log-preview-navigation" role="group" aria-label="${th(msg("logPanel.logPages", "日志分页"))}" hidden>
        <button type="button" class="icon-button" data-page="previous" aria-label="${previous}" title="${previous}">${icon('caretLeft')}</button>
        <button type="button" class="icon-button" data-page="next" aria-label="${next}" title="${next}">${icon('caretRight')}</button>
      </div>
      <button type="button" data-action="copy" aria-label="${copy}" title="${copy}">${icon('copy')}<span>${copy}</span></button>
    </header><textarea class="log-json" aria-label="${th(msg("logPanel.logContents", "日志内容"))}" readonly spellcheck="false" wrap="off"></textarea></section></section>`;
  });
  container.append(panel);
  let selectedSession = '', busy = false, syncing = false, refreshRequested = false, disposed = false, generation = 0, snapshotGeneration = 0;
  let sessions: { value: string; label: string }[] = [];
  let sessionDates: { sessionId: string; current: boolean; startedAt: string }[] = [];
  const sessionOptions = () => sessionDates.map(s => ({ value: s.sessionId, label: `${s.current ? t(msg("logPanel.current", "本次")) : t(msg("logPanel.history", "历史"))} · ${formatDate(s.startedAt)}` }));
  const descriptions = new Map<string, string>();
  const description = panel.querySelector<HTMLTextAreaElement>('#log-description')!;
  const textarea = panel.querySelector<HTMLTextAreaElement>('.log-json')!;
  const result = panel.querySelector<HTMLElement>('.log-result')!;
  const storage = panel.querySelector<HTMLElement>('.log-storage')!;
  const feedback = panel.querySelector<HTMLElement>('.log-feedback')!;
  const toast = (text: string | (() => string), error = false) => {
    (dialog.open ? dialog : document.body).append(toasts.stack);
    toasts.show(text, { kind: error ? 'error' : 'info', durationMs: error ? 0 : 7000 });
  };
  const fitDescription = () => {
    if (pane.hidden) return;
    if (!description.value) { description.style.removeProperty('height'); return; }
    description.style.height = 'auto';
    description.style.height = `${description.scrollHeight}px`;
  };
  let reportDocument: Awaited<ReturnType<typeof exportLog>> | undefined;
  const menu = installChoiceMenu('log-session', [], value => {
    selectedSession = value; description.value = descriptions.get(value) ?? ''; fitDescription(); reportDocument = undefined; syncMenu(); void action('select', snapshot);
  });
  const syncMenu = () => menu.sync(selectedSession, sessions.find(s => s.value === selectedSession)?.label ?? t(msg("logPanel.noLogsYet", "暂无日志")), sessions.length > 0 && !busy);
  const controls = () => {
    syncMenu(); description.disabled = busy || !selectedSession;
    panel.querySelectorAll<HTMLButtonElement>('[data-action]').forEach(button => { button.disabled = busy || !reportDocument; });
    panel.setAttribute('aria-busy', String(busy));
  };
  const showFeedback = () => { storage.hidden = !storage.textContent; result.hidden = !result.textContent; feedback.hidden = storage.hidden && result.hidden; };
  let messageText: string | (() => string) = '';
  const message = (text: string | (() => string) = '', error = false) => { messageText = text; result.textContent = typeof text === 'function' ? text() : text; result.dataset.error = String(error); showFeedback(); };
  const storageStatus = () => {
    storage.textContent = sessionLog.storageState === 'failed' ? t(msg("logPanel.localSavingFailedDownloadABackupOf", "本地保存失败，请下载日志备份")) : '';
    showFeedback();
  };
  const unsubscribe = sessionLog.subscribe(storageStatus);
  let previewPage = 0;
  const renderReport = () => {
    if (!reportDocument) return;
    const preview = logPreview(reportDocument, previewPage, t(msg('logPanel.previewTruncated', ' …（完整内容见下载日志）'))); previewPage = preview.page;
    textarea.value = preview.text; textarea.rows = Math.max(1, Math.min(12, preview.text.split('\n').length)); textarea.dataset.sessionId = reportDocument.sessionId;
    panel.querySelector('.log-preview-status')!.textContent = t(msg('logPanel.pagination', '第 {page}/{pages} 页 · 共 {count} 条事件'), { page: preview.page + 1, pages: preview.pages, count: reportDocument.events.length });
    panel.querySelector<HTMLElement>('.log-preview-navigation')!.hidden = preview.pages === 1;
    panel.querySelector<HTMLButtonElement>('[data-page="previous"]')!.disabled = preview.page === 0;
    panel.querySelector<HTMLButtonElement>('[data-page="next"]')!.disabled = preview.page === preview.pages - 1;
  };
  for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-page]')) button.onclick = () => {
    previewPage += button.dataset.page === 'next' ? 1 : -1; renderReport();
  };
  description.addEventListener('input', () => { fitDescription(); descriptions.set(selectedSession, description.value); message(); });
  async function snapshot(serialize = false, followLatest = true) {
    const ticket = ++snapshotGeneration, id = selectedSession;
    const doc = await exportLog(id || undefined, descriptions.get(id) ?? '');
    if (ticket === snapshotGeneration && id === selectedSession) { reportDocument = doc; if (followLatest) previewPage = Math.max(0, Math.ceil(doc.events.length / 25) - 1); renderReport(); }
    return { json: serialize ? JSON.stringify(withLogDescription(doc, description.value), null, 2) : '', filename: `voidplayer-log-${doc.startedAt.slice(0, 10)}-${doc.sessionId.slice(0, 8)}.json` };
  }
  async function refresh() {
    const request = ++generation;
    // Paint the current bounded preview before asking disk for history.
    if (!selectedSession) {
      selectedSession = sessionLog.summary().sessionId;
      sessions = [{ value: selectedSession, label: t(msg("logPanel.currentSession", "本次会话")) }]; menu.setOptions(sessions);
      await snapshot();
    }
    const selected = selectedSession;
    const history = await getLogSessions();
    if (request !== generation || (!dialog.open || pane.hidden)) return;
    sessionDates = history.sessions; sessions = sessionOptions();
    selectedSession = sessions.some(s => s.value === selected) ? selected : sessionLog.summary().sessionId;
    description.value = descriptions.get(selectedSession) ?? '';
    fitDescription();
    menu.setOptions(sessions); syncMenu();
    await snapshot(false, !reportDocument);
    const historyError = history.error;
    if (historyError) message(() => t(msg("logPanel.unableToReadLogHistory", "历史日志读取异常：{p0}"), { p0: diagnosticMessage(historyError) }), true);
  }
  const action = async (name: string, work: () => unknown | Promise<unknown>, record = true) => {
    if (busy) return;
    ++generation; ++snapshotGeneration;
    busy = true; message(); controls();
    try { if (record) await traceOperation('ui', `logs.${name}`, { sessionId: selectedSession }, work); else await work(); }
    catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (name === 'upload') toast(text, true); else message(() => diagnosticMessage(text), true);
    }
    finally {
      busy = false;
      if (!disposed) {
        controls();
        if (refreshRequested) syncVisibleLogs();
      }
    }
  };
  const stopDynamicLanguage = onLanguageChange(() => {
    if (sessionDates.length) sessions = sessionOptions();
    else if (selectedSession) sessions = [{ value: selectedSession, label: t(msg("logPanel.currentSession", "本次会话")) }];
    menu.setOptions(sessions); controls(); storageStatus(); renderReport(); result.textContent = typeof messageText === 'function' ? messageText() : messageText;
  });
  controls();
  const onPaneChange = () => {
    if (dialog.open && !pane.hidden) { message(); fitDescription(); storageStatus(); syncVisibleLogs(); }
    else { refreshRequested = false; ++generation; ++snapshotGeneration; }
  };
  dialog.addEventListener('settings-pane-change', onPaneChange);
  onPaneChange();
  window.addEventListener('resize', fitDescription);
  function syncVisibleLogs() {
    if (disposed || !dialog.open || pane.hidden) return;
    if (busy || syncing) { refreshRequested = true; return; }
    syncing = true; refreshRequested = false;
    void refresh().catch(error => { if (!disposed && dialog.open && !pane.hidden) message(() => diagnosticMessage(error instanceof Error ? error.message : String(error)), true); }).finally(() => {
      syncing = false;
      if (!disposed) { controls(); if (refreshRequested && !busy) syncVisibleLogs(); }
    });
  }
  window.addEventListener('focus', syncVisibleLogs);
  const onVisibilityChange = () => { if (!document.hidden) syncVisibleLogs(); };
  document.addEventListener('visibilitychange', onVisibilityChange);
  const syncTimer = window.setInterval(syncVisibleLogs, 15_000);
  panel.querySelector('[data-action="download"]')!.addEventListener('click', () => void action('download', async () => {
    const { json, filename } = await snapshot(true);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = filename;
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    message(() => t(msg("logPanel.downloadStarted", "下载已开始")));
  }));
  panel.querySelector('[data-action="copy"]')!.addEventListener('click', () => void action('copy', async () => {
    const { json } = await snapshot(true);
    try { await navigator.clipboard.writeText(json); message(() => t(msg("logPanel.logsCopied", "日志已复制"))); }
    catch (error) {
      log.warn('ui', '剪贴板复制失败', { error });
      message(() => t(msg("logPanel.copyFailedDownloadLogsToSaveThe", "复制失败，请使用下载日志保存完整内容")));
    }
  }));
  panel.querySelector('[data-action="upload"]')!.addEventListener('click', () => void action('upload', async () => {
    if (localOnly) return;
    const { json } = await snapshot(true);
    let response: Response;
    try { response = await fetch('/api/logs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-voidplayer-action': 'log' }, body: json }); }
    catch (error) { log.warn('ui', '日志上传请求失败', { error }); throw new Error(t(msg("logPanel.unableToConnectToThisServerRetry", "无法连接当前服务器，请重试或下载日志"))); }
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(t(msg("logPanel.uploadFailed", "上传失败（{p0}）{p1}"), { p0: response.status, p1: body?.error ? `：${body.error}` : t(msg("logPanel.youCanDownloadLogsInstead", "，可改用下载日志")) }));
    }
    const body = await response.json();
    try {
      await navigator.clipboard.writeText(body.name);
      toast(() => t(msg("logPanel.logsUploadedFilenameCopied", "日志已上传，文件名已复制：{p0}"), { p0: body.name }));
    } catch (error) {
      log.warn('ui', '日志文件名复制失败', { error });
      toast(() => t(msg("logPanel.logsUploadedUnableToCopyFilename", "日志已上传，无法自动复制文件名：{p0}"), { p0: body.name }), true);
    }
  }));
  const onClose = () => { document.body.append(toasts.stack); refreshRequested = false; ++generation; ++snapshotGeneration; };
  dialog.addEventListener('close', onClose);
  return () => { stopPanelLanguage(); stopDynamicLanguage(); disposed = true; ++generation; ++snapshotGeneration; menu.dispose(); unsubscribe(); dialog.removeEventListener('settings-pane-change', onPaneChange); dialog.removeEventListener('close', onClose); window.removeEventListener('resize', fitDescription); window.removeEventListener('focus', syncVisibleLogs); document.removeEventListener('visibilitychange', onVisibilityChange); clearInterval(syncTimer); panel.remove(); };
}
