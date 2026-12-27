import { overviewShell } from './overview.ts';
import { logStorageShell } from './log-storage.ts';
import { recordBackButton } from './presentation.ts';
import { analysisSettingsShell } from './analysis.ts';
import { t, th, msg } from '../i18n.ts';
import { annotationAdminShell } from './annotations.ts';
import { cacheShell } from './caches.ts';
import { measurementShell } from './measurement.ts';
import { icon } from '../ui/icons.ts';
export const PANES = () => [['overview', t(msg("admin.overviewTitle", "概览")), 'grid'], ['library', t(msg("admin.libraryTitle", "媒体库")), 'film'], ['caches', t(msg("admin.cacheTitle", "缓存")), 'database'], ['annotations', t(msg("admin.marksTab", "标注")), 'note'], ['logs', t(msg("admin.logsTitle", "日志")), 'fileText'], ['measurements', t(msg("admin.measureTitle", "测速")), 'gauge'], ['preferences', t(msg('admin.preferencesTitle', '首选项')), 'settings']] as const;
export function adminShell() {
  return `<div class="admin-layout">
    <nav class="admin-navigation category-navigation" aria-label="${th(msg("admin.navCategory", "管理分类"))}">
      <div class="admin-navigation-heading"><button id="admin-navigation-toggle" class="icon-button" type="button" aria-controls="admin-navigation-items" aria-expanded="true" aria-label="${th(msg('admin.collapseNavigation', '折叠侧栏'))}">${icon('sidebar')}</button><a class="admin-brand" href="/"><img src="/favicon.svg" alt="">VoidPlayer</a></div>
      <div id="admin-navigation-items" class="admin-navigation-items category-tabs">${PANES().map(([id, label, glyph]) => `<button type="button" data-pane="${id}" aria-label="${label}" aria-current="${id === 'overview' ? 'page' : 'false'}">${icon(glyph)}<span class="admin-nav-label">${label}</span></button>`).join('')}</div>
      <a class="admin-back" href="/" aria-label="${th(msg("admin.backToPlayer", "返回播放器"))}">${icon('caretLeft')}<span class="admin-nav-label">${th(msg("admin.backToPlayer", "返回播放器"))}</span></a>
    </nav>
    <main class="admin-content">
      ${overviewShell()}
      ${cacheShell()}

      ${annotationAdminShell()}
      ${measurementShell()}
      <section id="pane-preferences" hidden><header class="admin-heading"><h1>${th(msg('admin.preferencesTitle', '首选项'))}</h1></header>
        <div class="admin-preference-group">
          <div>
            <h2>${th(msg('admin.generalPreferences', '通用'))}</h2>
            <p class="admin-caption">${th(msg('admin.languageScope', '语言选择会同步到本浏览器中的播放器。'))}</p>
          </div>
          <div class="admin-panel admin-preference-row">
            <label for="language-choice">${th(msg('admin.interfaceLanguage', '界面语言'))}</label>
            <div class="admin-language">
              <button type="button" id="language-choice" class="choice-trigger" aria-label="${th(msg('language.label', '语言 / Language'))}"></button>
              <span id="language-status" role="status"></span>
            </div>
          </div>
        </div>
        ${analysisSettingsShell()}
      </section>
      <section id="pane-library" hidden><header class="admin-heading"><h1>${th(msg("admin.libraryTitle", "媒体库"))}</h1></header>
        <div class="admin-section-title admin-roots-heading">
          <h2 id="roots-heading"><button type="button" id="roots-toggle" aria-expanded="true" aria-controls="roots-form">
            ${icon('down')}${th(msg('sources.mountList', '库列表'))}
          </button></h2>
          <span id="roots-draft-state" class="admin-caption" hidden>${th(msg('admin.unsavedChanges', '有未保存的修改'))}</span>
        </div>
        <form id="roots-form" class="admin-panel" aria-labelledby="roots-heading"><div class="admin-section-heading admin-roots-toolbar">
          <button type="button" id="add-root">${icon('plusRegular')}${th(msg("admin.addDir", "添加目录"))}</button>
          <div class="admin-button-group admin-root-actions">
            <button type="button" id="reset-roots">${th(msg("admin.revertChanges", "还原修改"))}</button>
            <button type="submit" id="save-roots" class="icon-button admin-primary" aria-label="${th(msg("admin.saveDirs", "保存目录"))}" title="${th(msg("admin.saveDirs", "保存目录"))}">${icon('save')}</button>
          </div>
        </div><div class="admin-root-columns" aria-hidden="true">
          <span>${th(msg('admin.wsName', '名称'))}</span>
          <span>${th(msg('admin.serverPath', '服务器路径'))}</span>
          <span>${th(msg('admin.scanStatus', '扫描状态'))}</span>
        </div><div id="root-editor" class="admin-root-editor"></div>
          <p id="roots-empty" class="admin-caption" hidden>${th(msg('admin.emptyRoots', '添加服务器上的媒体目录后，这里会显示扫描状态。'))}</p>
          <div id="scan-issues" hidden><div class="admin-section-heading"><h3 id="scan-error-count"></h3><div id="scan-error-pages" class="admin-button-group"><button type="button" id="errors-prev" class="icon-button" aria-label="${th(msg("admin.prevErrors", "上一页错误"))}">${icon('previous')}</button><button type="button" id="errors-next" class="icon-button" aria-label="${th(msg("admin.nextErrors", "下一页错误"))}">${icon('next')}</button></div></div><div id="scan-errors" class="admin-error-list"></div></div>
        </form>
        <h2 id="media-management-heading">${th(msg('admin.mediaManagement', '媒体管理'))}</h2>
        <section class="admin-panel admin-library-card" aria-labelledby="media-management-heading"><div id="admin-library-browser" class="library-pane" aria-label="${th(msg('shell.browseLibrary', '浏览媒体库'))}"></div></section>
      </section>
      <section id="pane-logs" hidden><header class="admin-heading"><h1>${th(msg("admin.logsTitle", "日志"))}</h1><button type="button" id="refresh-logs" class="icon-button" aria-label="${th(msg("admin.refreshLogs", "刷新日志"))}">${icon('refreshRegular')}</button></header>

        ${logStorageShell()}
        <div class="admin-log-toolbar"><div class="admin-log-tabs" role="group" aria-label="${th(msg("admin.logType", "日志类型"))}"><button type="button" data-log-mode="uploads" aria-pressed="true">${th(msg("admin.uploadedLogs", "上传日志"))}</button><button type="button" data-log-mode="requests" aria-pressed="false">${th(msg("admin.requestRecords", "请求记录"))}</button></div>
          <form id="log-pages" class="admin-log-pages" aria-label="${th(msg('admin.logPagination', '日志翻页'))}">
            <span id="logs-record-count"></span>
            <div class="library-history"><button type="button" id="logs-prev" class="icon-button" aria-label="${th(msg('admin.prevPage', '上一页'))}" disabled>${icon('caretLeft')}</button>
            <button type="button" id="logs-next" class="icon-button" aria-label="${th(msg('admin.nextPage', '下一页'))}" disabled>${icon('caretRight')}</button></div>
            <div class="admin-log-page-position"><input id="logs-page" type="text" inputmode="numeric" pattern="[1-9][0-9]*" maxlength="10" value="1" required aria-label="${th(msg('admin.pageNumber', '页码'))}"><span id="logs-page-count"></span></div>
            <button type="submit">${th(msg('admin.goToPage', '跳转'))}</button>
            <button type="button" id="logs-page-size" class="choice-trigger" aria-label="${th(msg('admin.pageSize', '每页条目数'))}"></button>
          </form></div>
        <div id="uploads-view" class="admin-records"><div class="admin-record-list"><h2>${th(msg('admin.uploadedReports', '上传报告'))}</h2><div class="admin-panel admin-list-panel"><div id="log-list" class="library-row-surface"></div></div></div>
          <div class="admin-report-prompt admin-empty">
            ${icon('fileText')}<strong>${th(msg('admin.reportDetails', '报告详情'))}</strong>
            <p>${th(msg('admin.selectLog', '选择一份日志查看内容'))}</p>
          </div>
          <div class="admin-record-detail" hidden>${recordBackButton()}<h2>${th(msg('admin.reportDetails', '报告详情'))}</h2><div class="admin-panel admin-log-detail"><div class="admin-actions"><span id="log-description" class="admin-caption">${th(msg("admin.selectLog", "选择一份日志查看内容"))}</span><button type="button" id="download-log" disabled>${icon('download')}${th(msg("admin.download", "下载"))}</button><button type="button" id="delete-log" class="icon-button admin-danger" aria-label="${th(msg("admin.deleteSelectedLog", "删除选中日志"))}" disabled>${icon('trash')}</button></div><div id="delete-log-confirm" class="admin-inline-confirm" hidden><span>${th(msg("admin.deleteLogConfirm", "从服务器删除这份日志？此操作无法撤销"))}</span><button type="button" id="confirm-delete-log">${th(msg("admin.deleteLog", "删除日志"))}</button><button type="button" id="cancel-delete-log">${th(msg("admin.cancel", "取消"))}</button></div><textarea id="log-json" spellcheck="false" aria-label="${th(msg("admin.logJson", "日志 JSON"))}" readonly placeholder="${th(msg("admin.logPlaceholder", "日志内容会显示在这里"))}"></textarea></div></div>
        </div><div id="requests-view" hidden><div class="admin-request-head"><span>${th(msg("admin.reqTimeUser", "时间 / 用户"))} / IP</span><span>${th(msg("admin.reqRequest", "请求"))}</span><span>${th(msg("admin.reqStatus", "状态"))}</span><span>${th(msg("admin.reqDuration", "耗时"))}</span></div><div id="request-list"></div><p id="requests-empty" class="admin-caption" hidden>${th(msg('admin.noRequestHistory', '暂无请求记录'))}</p></div>

      </section>
    </main></div>`;
}
