import type { Catalog } from './locale.ts';

type Pattern = { id: string; parts: string[]; weight: number };
type Format = (id: string, values?: Record<string, string>) => string;

// Only registered, complete diagnostics are eligible. Never use raw values as
// regular expressions. In particular, file names may themselves look like errors.
function match(parts: string[], text: string) {
  if (!text.startsWith(parts[0]) || !text.endsWith(parts.at(-1)!)) return;
  const values: Record<string, string> = {};
  let start = parts[0].length;
  for (let i = 1; i < parts.length; i += 2) {
    const delimiter = parts[i + 1];
    const end = i + 2 === parts.length ? text.length - delimiter.length : text.indexOf(delimiter, start);
    if (end < start) return;
    values[parts[i]] = text.slice(start, end);
    start = end + delimiter.length;
  }
  return values;
}

function index(sources: Catalog) {
  const exact = new Map<string, string>(), patterns: Pattern[] = [];
  // The build permits only simple placeholders in diagnostics. Run the existing
  // Chinese formatters once to recover their delimiters, without shipping a
  // second copy of the text or an ICU parser.
  const markers = new Proxy<Record<string, string>>({}, { get: (_, name) => '\0' + String(name) + '\0' });
  for (const [id, source] of Object.entries(sources)) {
    if (!id.startsWith('diagnostic.') || !source) continue;
    const parts = source(markers).split('\0');
    if (parts.length === 1) exact.set(parts[0], id);
    else patterns.push({ id, parts, weight: parts.filter((_, i) => i % 2 === 0).join('').length });
  }
  patterns.sort((a, b) => b.weight - a.weight);
  return { exact, patterns };
}

export function createDiagnosticTranslator(sources: Catalog, format: Format) {
  let lookup: ReturnType<typeof index> | undefined;
  function translate(raw: string, depth = 0): string {
    if (!raw || depth > 4 || raw.length > 65_536 || !/\p{Script=Han}/u.test(raw)) return raw;
    lookup ??= index(sources);
    const id = lookup.exact.get(raw);
    if (id) return format(id);
    const prefix = /^(MP4|FLV|Annex-B)：/.exec(raw);
    if (prefix) {
      const rest = raw.slice(prefix[0].length), translated = translate(rest, depth + 1);
      return rest === translated ? raw : prefix[1] + ': ' + translated;
    }
    for (const { id, parts } of lookup.patterns) {
      const values = match(parts, raw);
      if (!values) continue;
      for (const name of ['context', 'cause', 'operation']) {
        if (values[name]) values[name] = translate(values[name], depth + 1);
      }
      if (values.fields) values.fields = values.fields.split('、').map(v => translate(v, depth + 1)).join(', ');
      if (id === 'diagnostic.source.changed' && values.changes) {
        // A file name can itself contain list separators or diagnostic text.
        // Only the initial name label and the final numeric size pair are fields.
        values.changes = values.changes
          .replace(/^文件名 /, () => format('diagnostic.file.fieldName') + ' ')
          .replace(/(^|、)大小 (?=\d+ → \d+$)/, (_, separator) => (separator ? ', ' : '') + format('diagnostic.file.fieldSize') + ' ');
      }
      return format(id, values);
    }
    return raw;
  }
  return translate;
}
