import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const generic = /^(?:an error occurred|something went wrong|unknown error|error|invalid input|invalid|failed|oops)$/i;
function genericSentences(text: string): string[] {
  return text.split(/[.!?\n]+/).map((s) => s.trim()).filter((s) => generic.test(s));
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /\.(?:[cm]?[jt]sx?|css|html|json)$/.test(path) ? [path] : [];
  });
}

// "error" and "failed" also name protocol states. Exempt only their structural
// uses, never message/result/error values, JSX text, labels, or fallback strings.
function protocolState(node: ts.Node, value: string): boolean {
  if (!/^(error|failed)$/i.test(value)) return false;
  let current = node;
  while (ts.isConditionalExpression(current.parent)) current = current.parent;
  const parent = current.parent;
  if (ts.isLiteralTypeNode(parent)) return true;
  // `redirect: "error"` is fetch's redirect mode, not a message
  if (ts.isPropertyAssignment(parent) && /^(type|status|state|stoppedBy|event|redirect)$/.test(parent.name.getText())) return true;
  if (ts.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(op)) return true;
    if (op === ts.SyntaxKind.EqualsToken && /\.stoppedBy$/.test(parent.left.getText())) return true;
  }
  return ts.isCaseClause(parent);
}

describe("ALL-4 generic-string lint", () => {
  it("matches whole strings and sentences, not useful explanations", () => {
    for (const phrase of ["An error occurred", "Something went wrong", "Unknown error", "Error", "Invalid input", "invalid", "Failed", "Oops"]) {
      expect(genericSentences(` ${phrase.toUpperCase()}! `)).toHaveLength(1);
      expect(genericSentences(`Chat stopped. ${phrase}. Retry.`)).toHaveLength(1);
    }
    expect(genericSentences("invalid JSON in the request body. Send valid JSON.")).toEqual([]);
    expect(genericSentences("Tool call failed. Check the connection.")).toEqual([]);
  });

  it("has no generic sentences in web sources or server error/message sources", () => {
    const hits: string[] = [];
    // Scan all server literals too: catches errors routed through helpers and
    // providers without a fragile hand-maintained list of HTTP/UI sinks.
    for (const file of [...sources("web/src"), ...sources("server")]) {
      const source = readFileSync(file, "utf8");
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
        file.endsWith("tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)) {
          if (!protocolState(node, node.text)) {
            for (const phrase of genericSentences(node.text)) {
              const line = ast.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              hits.push(`${relative(".", file).replaceAll("\\", "/")}:${line}: ${JSON.stringify(phrase)}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });
});
