import { requireElement as $ } from '../ui/require-element.ts';
import { th, t, msg } from '../i18n.ts';
import { localizedText, type LocalizedValue } from '../ui/live-localization.ts';
import { rootReason, requestError } from './diagnostics.ts';
import type {AnalysisSettings as Settings,AnalysisResources as Resources} from '../../shared/service/admin.ts';

export function analysisSettingsShell() {
  return `<div class="admin-preference-group">
    <div>
      <h2 id="analysis-settings-title">${th(msg('admin.analysisResources', '分析资源'))}</h2>
      <p id="analysis-resource-status" class="admin-caption" role="status"></p>
    </div>
    <form id="analysis-resources" aria-labelledby="analysis-settings-title" class="admin-settings-card">
      <div class="admin-analysis-fields">
        <label>
          <span>${th(msg('admin.analysisConcurrency', '服务端分析并发数'))}</span>
          <input id="analysis-concurrency" type="number" min="1" max="32" step="1" required disabled aria-describedby="analysis-resource-status">
        </label>
        <label class="admin-auto-row">
          <span>${th(msg('admin.analysisAutomaticThreads', '按编码和服务器负载分配解码线程'))}</span>
          <input id="analysis-auto-threads" type="checkbox" role="switch" disabled>
        </label>
        <label>
          <span>${th(msg('admin.analysisThreads', '解码线程上限'))}</span>
          <input id="analysis-threads" type="number" min="1" max="4" step="1" required disabled>
        </label>
        <label>
          <span>${th(msg('admin.analysisContexts', '帧上下文数'))}</span>
          <input id="analysis-contexts" type="number" min="1" max="1" step="1" required disabled aria-describedby="analysis-contexts-hint">
        </label>
        <p class="admin-caption" id="analysis-contexts-hint">${th(msg('admin.contextsHint', '帧上下文数不能超过解码线程上限。'))}</p>
      </div>
      <div class="admin-form-actions">
        <span id="analysis-resource-save-state" class="admin-caption" role="status"></span>
        <button id="analysis-resource-reload" type="button">${th(msg('admin.analysisReload', '载入配置'))}</button>
        <button id="analysis-resource-save" type="submit" class="admin-primary" disabled>${th(msg('admin.analysisSave', '保存分析配置'))}</button>
      </div>
    </form>
  </div>`;
}

export function installAnalysisSettings(
  signal: AbortSignal,
  api: <T>(url: string, method?: string, body?: unknown) => Promise<T>,
  notice: (value: LocalizedValue, error?: boolean) => void,
) {
  const input = $('analysis-concurrency') as HTMLInputElement;
  const threads = $('analysis-threads') as HTMLInputElement;
  const contexts = $('analysis-contexts') as HTMLInputElement;
  const automatic = $('analysis-auto-threads') as HTMLInputElement;
  const inputs = [input, automatic, threads, contexts];
  const decoder = () => ({ threads: threads.valueAsNumber, contexts: contexts.valueAsNumber });
  let settings: Settings | undefined, dirty = false, busy = false;
  function controls() {
    for (const field of inputs) field.disabled = busy || !settings?.writable;
    if (automatic.checked) threads.disabled = contexts.disabled = true;
    $('analysis-contexts-hint').hidden = automatic.checked;
    for (const field of [input, threads, contexts]) {
      const invalid = !field.disabled && !field.validity.valid;
      field.setAttribute('aria-invalid', String(invalid));
      if (invalid) field.setAttribute('aria-description', field.validationMessage);
      else field.removeAttribute('aria-description');
    }
    $('analysis-resource-save').toggleAttribute('disabled', busy || !dirty || !settings?.writable || inputs.some(field => !field.disabled && !field.validity.valid));
    $('analysis-resource-reload').toggleAttribute('disabled', busy);
    localizedText($('analysis-resource-save-state'), () => busy ? t(msg('admin.saving', '正在保存…'))
      : settings?.reasonCode ? rootReason(settings.reasonCode, null)
      : dirty ? t(msg('admin.unsavedChanges', '有未保存的修改'))
      : settings ? t(msg('admin.analysisSaved', '分析配置已保存')) : '');
  }
  function update(value: Resources) {
    localizedText($('analysis-resource-status'), () => t(msg('admin.analysisResourceStatus', '当前上限 {limit} 路 · {running} 项运行中 · {queued} 项排队'), { limit: value.concurrency, running: value.running, queued: value.queued }));
  }
  function accept(value: Settings) {
    settings = value; dirty = false; input.value = String(value.concurrency);
    input.min = String(value.min); input.max = String(value.max);
    automatic.checked = value.automatic;
    threads.max = String(value.maxThreads);
    threads.value = contexts.max = String(value.decoder.threads);
    contexts.value = String(value.decoder.contexts);
    update(value);
  }
  async function load(reset = false) {
    if (busy || (dirty && !reset)) return;
    busy = true; controls();
    try { accept(await api<Settings>('/api/admin/analysis')); }
    catch (error) { if (!signal.aborted) notice(() => requestError(error), true); }
    finally { busy = false; controls(); }
  }
  for (const field of inputs) field.addEventListener('input', () => {
    const current = decoder();
    contexts.max = threads.validity.valid ? String(current.threads) : '1';
    dirty = input.valueAsNumber !== settings?.concurrency || automatic.checked !== settings?.automatic ||
      (!automatic.checked && (current.threads !== settings?.decoder.threads || current.contexts !== settings?.decoder.contexts));
    controls();
  }, { signal });
  $('analysis-resource-reload').addEventListener('click', () => void load(true), { signal });
  $('analysis-resources').addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !dirty || !settings?.writable || inputs.some(field => !field.reportValidity())) return;
    busy = true; controls();
    void api<Settings>('/api/admin/analysis', 'PUT', { revision: settings.revision, concurrency: input.valueAsNumber, decoder: automatic.checked ? 'auto' : decoder() })
      .then(accept).catch(error => { if (!signal.aborted) notice(() => requestError(error), true); })
      .finally(() => { busy = false; controls(); });
  }, { signal });
  return { load, update, get dirty() { return dirty; } };
}
