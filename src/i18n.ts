import zhCN from './i18n/generated/zh-CN.js';
import { createDiagnosticTranslator } from './i18n/diagnostics.ts';
import type { Sources, MessageParameters } from './i18n/generated/types.ts';
import { createLocaleController, parseLanguagePreference, resolveLocale } from './i18n/locale.ts';
import type { Locale, LanguagePreference } from './i18n/locale.ts';
export { parseLanguagePreference, resolveLocale };
export type { Locale, LanguagePreference };
export type MessageKey = keyof Sources;
export type Descriptor<K extends MessageKey = MessageKey> = { id: K; source: Sources[K] };
/** Source is required by extraction and type checking; runtime descriptors use only the ID. */
export function msg<K extends MessageKey>(id: K, _source: Sources[K]): Descriptor<K> { return id as unknown as Descriptor<K>; }
type Args<K extends MessageKey> = keyof MessageParameters[K] extends never ? [] : [MessageParameters[K]];
export const LANGUAGE_KEY = 'voidplayer.language';
let englishAttempt = 0;
let translateDiagnostic: ((raw: string) => string) | undefined;
const englishCatalogURL = '__EN_CATALOG_URL__'; // Vite emits the compiled module, including its runtime dependencies.
const controller = createLocaleController(zhCN, async () => {
  const attempt=englishAttempt++;
  // WebKit retains a failed module-map entry even after connectivity returns.
  // Use a new URL only on retry; successful catalogs remain cached by the controller.
  const english: typeof import('./i18n/generated/en.js') = attempt === 0 ? await import('./i18n/generated/en.js')
    : await import(/* @vite-ignore */ `${englishCatalogURL}?retry=${attempt}`);
  translateDiagnostic = createDiagnosticTranslator(english.diagnosticSources, controller.message);
  return english.default;
}, (locale,preference,persist) => {
  if(typeof document !== 'undefined')document.documentElement.lang=locale;
  if(persist)try { if(preference==='system')localStorage.removeItem(LANGUAGE_KEY);else localStorage.setItem(LANGUAGE_KEY,preference); }catch { /* Switching works in restricted storage contexts. */ }
});
export const getLocale=controller.getLocale;
export const getLanguagePreference=controller.getPreference;
export const getLocaleRevision=controller.getRevision;
export const onLanguageChange=controller.subscribe;
export function coreDiagnostic(raw: string) { return getLocale() === 'en' && translateDiagnostic ? translateDiagnostic(raw) : raw; }
export function t<K extends MessageKey>(descriptor: Descriptor<K>, ...args: Args<K>): string {
  return controller.message(descriptor as unknown as string,args[0] as Record<string,string|number> | undefined);
}
export function th<K extends MessageKey>(descriptor: Descriptor<K>, ...args: Args<K>): string {
  return t(descriptor,...args).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll("'",'&#39;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}
export async function setLanguage(choice: LanguagePreference, options: {persist?:boolean;languages?:readonly string[]}={}) {
  await controller.set(choice,options.languages ?? (typeof navigator==='undefined'?[]:navigator.languages),options.persist!==false);
}
function readPreference() {try {return parseLanguagePreference(localStorage.getItem(LANGUAGE_KEY));}catch{return 'system' as const;}}
export async function initializeLanguage() {
  try { await setLanguage(readPreference(),{persist:false}); }
  catch { await setLanguage('zh-CN',{persist:false}); }
  if((import.meta.env?.DEV || import.meta.env?.VITE_I18N_PSEUDO === '1') && new URL(location.href).searchParams.has('pseudo-locale')) await previewPseudoLocale();
  const life=new AbortController();
  window.addEventListener('storage',event=>{if(event.key===LANGUAGE_KEY||event.key===null)void setLanguage(readPreference(),{persist:false}).catch(()=>{});},{signal:life.signal});
  window.addEventListener('languagechange',()=>{if(getLanguagePreference()==='system')void setLanguage('system',{persist:false}).catch(()=>{});},{signal:life.signal});
  return ()=>life.abort();
}
const dateFormats=new Map<Locale,Intl.DateTimeFormat>();
export function formatDate(value:string|number|Date) {
  let format=dateFormats.get(getLocale());if(!format){format=new Intl.DateTimeFormat(getLocale(),{dateStyle:'short',timeStyle:'medium'});dateFormats.set(getLocale(),format);}
  const date=new Date(value);return Number.isNaN(date.getTime())?'—':format.format(date);
}
/** Recent rows progressively shorten the timestamp as the name column narrows. */
type RecentDateDetail = 'full' | 'minutes' | 'short';
const recentDateFormats = new Map<string, Intl.DateTimeFormat>();
export function formatRecentDate(value: number, now = Date.now(), detail: RecentDateDetail = 'full') {
  const date = new Date(value), today = new Date(now);
  if (!Number.isFinite(date.getTime())) return '—';
  const sameDay = date.toDateString() === today.toDateString();
  const withDate = detail !== 'short' || !sameDay;
  const withTime = detail !== 'short' || sameDay;
  const year = withDate && date.getFullYear() !== today.getFullYear() ? 'numeric' : undefined;
  const key = [getLocale(), detail, withDate, withTime, year].join('/');
  let format = recentDateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(getLocale(), {
      year, month: withDate ? 'numeric' : undefined, day: withDate ? 'numeric' : undefined,
      hour: withTime ? '2-digit' : undefined, minute: withTime ? '2-digit' : undefined,
      second: detail === 'full' ? '2-digit' : undefined, hourCycle: 'h23',
    });
    recentDateFormats.set(key, format);
  }
  return format.format(date);
}
const numberFormats=new Map<string,Intl.NumberFormat>();
export function formatNumber(value:number,options:Intl.NumberFormatOptions={}) {
  const key=getLocale()+JSON.stringify(options);let format=numberFormats.get(key);if(!format){format=new Intl.NumberFormat(getLocale(),options);numberFormats.set(key,format);}return format.format(value);
}
const storageUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
export function formatBytes(value: number) {
  let unit = 0;
  while (value >= 1024 && unit < storageUnits.length - 1) { value /= 1024; unit++; }
  return formatNumber(value, { maximumFractionDigits: unit ? 1 : 0 }) + ' ' + storageUnits[unit];
}
export async function previewPseudoLocale() {controller.preview((await import('./i18n/generated/pseudo.js')).default);}
