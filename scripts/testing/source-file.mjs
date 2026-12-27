import ts from 'typescript-ast';

// The compiler and AST tooling are pinned independently. Never analyze or
// rewrite a partial tree when the parser cannot understand newer syntax.
export function parseSource(file, code) {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const problem = tree.parseDiagnostics[0];
  if (problem) {
    const { line, character } = tree.getLineAndCharacterOfPosition(problem.start ?? 0);
    const message = ts.flattenDiagnosticMessageText(problem.messageText, '\n');
    throw new SyntaxError(file + ':' + (line + 1) + ':' + (character + 1) + ' TS' + problem.code + ': ' + message);
  }
  return tree;
}
