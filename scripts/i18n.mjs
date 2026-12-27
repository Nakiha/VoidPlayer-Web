import ts from 'typescript-ast';
import { parseSource } from './testing/source-file.mjs';
import MessageFormat from '@messageformat/core';
import compileModule from '@messageformat/core/compile-module.js';
import { parse } from '@messageformat/parser';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, relative } from 'node:path';
// Catalogs and scope paths are portable Git paths, regardless of host separators.
export const portablePath = path => path.replaceAll('\\', '/');
const sourcePath = (root, file) => portablePath(relative(root, file));
const readGenerated = file => readFileSync(file,'utf8').replaceAll('\r\n','\n');
import { fileURLToPath } from 'node:url';
export function parameters(source) {
  const result = {};
  function walk(tokens) { for (const token of tokens) {
    if (['argument','function','plural','selectordinal','select'].includes(token.type)) {
      const type = ['plural','selectordinal'].includes(token.type) || (token.type === 'function' && token.key === 'number') ? 'number' : 'string | number';
      if (result[token.arg] && result[token.arg] !== type) throw new Error(`Conflicting parameter type: ${token.arg}`);
      result[token.arg] = type;
    }
    for (const c of token.cases ?? []) walk(c.tokens);
  } } walk(parse(source)); return Object.fromEntries(Object.entries(result).sort());
}
// Error.message and reason fields cross worker, API and logging boundaries unchanged.
// Link them to display-only catalog entries without importing the UI into either core.
const diagnosticCalls = new Set([
  'bad', 'invalid', 'invalidVideo', 'unsupported', 'damaged', 'fail', 'this.fail', 'packetDecodeError', 'validateMarkText',
  'LocalDatabase', 'checkedHeap', 'warnings.push', 'reject',
]);
function diagnosticSource(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => '{}' + span.literal.text).join('');
}
function requiresTranslation(node, tree) {
  let owner = node.parent;
  while (owner && (ts.isBinaryExpression(owner) || ts.isConditionalExpression(owner)
    || ts.isParenthesizedExpression(owner) || ts.isAsExpression(owner))) owner = owner.parent;
  if (ts.isPropertyAssignment(owner)) return /^(reason|error|message|note|warning|indexWarning)$/.test(owner.name.getText(tree));
  if (!(ts.isCallExpression(owner) || ts.isNewExpression(owner))) return false;
  const name = owner.expression.getText(tree);
  return /(?:Error|Failure)$/.test(name) || diagnosticCalls.has(name);
}

export function extract(root) {
  const messages = {}, diagnostics = new Map(), unregistered = [];
  const location = resolve(root, 'locales/diagnostics.json');
  const registered = existsSync(location) ? JSON.parse(readFileSync(location, 'utf8')) : {};
  for (const [id, source] of Object.entries(registered)) {
    if (!/^diagnostic\.[a-zA-Z][a-zA-Z0-9.]*$/.test(id)) throw new Error('Invalid diagnostic ID: ' + id);
    const key = source.replace(/\{\w+\}/g, '{}');
    if (key.replaceAll('{}', '').match(/[{}]/) || key.includes('{}{}') || diagnostics.has(key)) {
      throw new Error('Ambiguous diagnostic: ' + id);
    }
    diagnostics.set(key, id);
    messages[id] = { source, params: parameters(source), locations: [] };
  }
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = resolve(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'generated') scan(file); continue; }
      if (!file.endsWith('.ts')) continue;
      const path = sourcePath(root, file), tree = parseSource(file, readFileSync(file, 'utf8'));
      const core = !/^src\/(?:ui|admin|i18n)\//.test(path);
      const at = node => path + ':' + (tree.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      function visit(node) {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'msg') {
          const [id, text] = node.arguments;
          if (!id || !text || !ts.isStringLiteral(id) || !ts.isStringLiteral(text)) {
            throw new Error('Descriptor must use literal id and source: ' + path);
          }
          if (id.text.startsWith('diagnostic.') || (messages[id.text] && messages[id.text].source !== text.text)) {
            throw new Error('Conflicting message ID: ' + id.text);
          }
          const message = messages[id.text] ??= { source: text.text, params: parameters(text.text), locations: [] };
          message.locations.push(at(node));
          return;
        }
        const raw = core && diagnosticSource(node);
        if (raw && /\p{Script=Han}/u.test(raw)) {
          const id = diagnostics.get(raw);
          if (id) messages[id].locations.push(at(node));
          else if (requiresTranslation(node, tree)) unregistered.push([at(node), raw]);
        }
        ts.forEachChild(node, visit);
      }
      visit(tree);
    }
  }
  scan(resolve(root, 'src'));
  if (existsSync(resolve(root, 'shared'))) scan(resolve(root, 'shared'));
  // Session errors with existing semantic codes are already translated via error.* in the UI.
  const known = new Set(Object.entries(messages).filter(([id]) => id.startsWith('error.')).map(([, m]) => m.source + '。'));
  const missing = unregistered.filter(([, raw]) => !known.has(raw));
  if (missing.length) throw new Error(missing.map(([at, raw]) => 'Unregistered diagnostic: ' + at + ': ' + raw).join('\n'));
  for (const id of diagnostics.values()) {
    if (!messages[id].locations.length) throw new Error('Unused diagnostic: ' + id);
  }
  return Object.fromEntries(Object.entries(messages).sort());
}
export function validate(messages,catalog) {
  for(const [id,message]of Object.entries(messages)){
    const entry=catalog[id];if(!entry?.translation)throw new Error(`Missing English translation: ${id}`);
    if(entry.needsReview || entry.source!==message.source)throw new Error(`Stale translation: ${id}; review translation and update source`);
    if(JSON.stringify(parameters(entry.translation))!==JSON.stringify(message.params))throw new Error(`Translation parameters differ: ${id}`);
    if (message.source.includes('<strong>')) {
      const tags = text => text.match(/<[^>]*>/g) ?? [];
      const expected = tags(message.source);
      if (Object.keys(message.params).length || expected.some(tag => !['<strong>','</strong>'].includes(tag)) || JSON.stringify(tags(entry.translation)) !== JSON.stringify(expected) || /[<>]/.test(entry.translation.replaceAll('<strong>','').replaceAll('</strong>',''))) throw new Error(`Invalid static rich translation: ${id}`);
    }
    new MessageFormat('en').compile(entry.translation);new MessageFormat('zh').compile(message.source);
  }
  for(const id of Object.keys(catalog))if(!messages[id])throw new Error(`Unknown catalog ID: ${id}`);
}
export function validateScope(root, inventory) {
  if (!inventory) extract(root);
  const scope = JSON.parse(readFileSync(resolve(root,'locales/scope.json'),'utf8'));
  function classified(directory) {
    for(const entry of readdirSync(directory,{withFileTypes:true})) {
      const file=resolve(directory,entry.name);
      if(entry.isDirectory())classified(file);
      else if(file.endsWith('.ts')&&!scope.files.includes(sourcePath(root,file)))throw new Error(`Unclassified UI file: ${sourcePath(root,file)}; add it to scope.json`);
    }
  }
  for (const directory of ['src/ui','src/admin']) if(existsSync(resolve(root,directory)))classified(resolve(root,directory));
  const used = new Set();
  for (const file of scope.files) {
    const tree = parseSource(file, readFileSync(resolve(root,file),'utf8'));
    function visit(node) {
      if (ts.isCallExpression(node) && node.expression.getText(tree) === 'msg') return;
      if ((ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) && /[\u4e00-\u9fff]/.test(node.text)) {
        let parent=node.parent, diagnostic=false;
        while(parent) {
          if(ts.isCallExpression(parent) && /(?:log|scoped)\b.*\.(?:info|warn|error|debug)$/.test(parent.expression.getText(tree)))diagnostic=true;
          parent=parent.parent;
        }
        if(!diagnostic) {
          const index=scope.exceptions.findIndex(e=>e.file===file && e.literal===node.text);
          if(index<0)throw new Error(`Unextracted scoped copy: ${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line+1}: ${node.text}`);
          used.add(index);
        }
      }
      ts.forEachChild(node,visit);
    }
    visit(tree);
  }
  scope.exceptions.forEach((e,i)=>{if(!used.has(i))throw new Error(`Unused scope exception: ${e.file}: ${e.literal}`);});
}
// Pseudo text expands only literal tokens; placeholders and ICU selection syntax survive.
export function pseudo(source) {
  let out=''; const ast=parse(source);
  function emit(tokens){return tokens.map(t=>t.type==='content'?t.value.split(/(<strong>|<\/strong>)/).map(part => /^<\/?strong>$/.test(part) ? part : part.replace(/[A-Za-z]/g,c=>c+'~')).join('') :t.type==='argument'?`{${t.arg}}`:t.type==='octothorpe'?'#':t.cases?`{${t.arg}, ${t.type}, ${t.cases.map(c=>`${c.key}{${emit(c.tokens)}}`).join(' ')}}`:`{${t.arg}, ${t.key}${t.param?', '+emit(t.param):''}}`).join('');}
  out=emit(ast);return `［${out} ········］`;
}
export function generate(root,mode='check') {
  const extracted=extract(root);
  // Only semantic content belongs in Git. Moving a descriptor must not change
  // the inventory or compiled catalogs; keep fresh navigation data locally.
  const messages=Object.fromEntries(Object.entries(extracted).map(([id,{source,params}])=>[id,{source,params}]));
  const location=resolve(root,'locales/en.json');const catalog=JSON.parse(readFileSync(location,'utf8'));
  if(mode==='extract'){
    const next={};for(const [id,m]of Object.entries(messages)){next[id]=catalog[id]??{source:m.source,translation:'',needsReview:true};if(next[id].source!==m.source)next[id].needsReview=true;}
    writeFileSync(location,JSON.stringify(next,null,2)+'\n');
    mkdirSync(resolve(root,'locales'),{recursive:true});writeFileSync(resolve(root,'locales/messages.json'),JSON.stringify(messages,null,2)+'\n');
    const directory=resolve(root,'.run/i18n');mkdirSync(directory,{recursive:true});
    const locations=Object.fromEntries(Object.entries(extracted).map(([id,m])=>[id,m.locations]));
    writeFileSync(resolve(directory,'message-locations.json'),JSON.stringify(locations,null,2)+'\n');return messages;
  }
  validate(messages,catalog);
  validateScope(root, extracted);
  const inventory=JSON.stringify(messages,null,2)+'\n';
  if(mode==='check' && readGenerated(resolve(root,'locales/messages.json'))!==inventory)throw new Error('Outdated message inventory; run npm run i18n:extract');
  const types='// Generated by scripts/i18n.mjs. Do not edit.\nexport interface Sources {\n'+Object.entries(messages).map(([id,m])=>`  ${JSON.stringify(id)}: ${JSON.stringify(m.source)};`).join('\n')+'\n}\nexport interface MessageParameters {\n'+Object.entries(messages).map(([id,m])=>`  ${JSON.stringify(id)}: { ${Object.entries(m.params).map(([n,t])=>`${JSON.stringify(n)}: ${t}`).join('; ')} };`).join('\n')+'\n}\n';
  const outputs={'types.ts':types};
  // Raw Chinese errors are already available at the point of failure. Their
  // reverse lookup catalog is needed only for English display.
  for (const locale of ['zh-CN', 'diagnostics', 'en', 'pseudo']) {
    const chinese = locale === 'zh-CN' || locale === 'diagnostics';
    const selected = Object.entries(messages).filter(([id]) => !chinese || id.startsWith('diagnostic.') === (locale === 'diagnostics'));
    const entries = Object.fromEntries(selected.map(([id, m]) =>
      [id, chinese ? m.source : locale === 'en' ? catalog[id].translation : pseudo(catalog[id].translation)]));
    outputs[locale + '.js'] = '// Generated by scripts/i18n.mjs. Do not edit.\n' +
      compileModule(new MessageFormat(chinese ? 'zh' : 'en'), entries) + '\n';
    outputs[locale+'.d.ts']='declare const catalog: Partial<Record<import("./types.ts").Sources extends infer S ? keyof S : never, (values?: Record<string, string | number>) => string>>;\nexport default catalog;\n';
  }
  for (const file of ['en.js', 'en.d.ts']) {
    outputs[file] += "export { default as diagnosticSources } from './diagnostics.js';\n";
  }
  mkdirSync(resolve(root,'src/i18n/generated'),{recursive:true});
  for(const [file,content]of Object.entries(outputs)){
    const target=resolve(root,'src/i18n/generated',file);if(mode==='compile')writeFileSync(target,content);else if(readGenerated(target)!==content)throw new Error(`Outdated generated file: ${file}; run npm run i18n:compile`);
  }
  return messages;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const messages=generate(process.cwd(),process.argv[2]??'check');console.log(`i18n ${process.argv[2]??'check'}: ${Object.keys(messages??extract(process.cwd())).length} messages`);
}
