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

// JSX renders text with whitespace collapsed: a line break and the following
// indentation are layout, not a sentence boundary, so "Something went\n  wrong"
// is one sentence on screen. JSX whitespace rules: trim each line, drop
// whitespace-only lines, join the rest with a single space.
function jsxText(text: string): string {
  return text.split("\n").map((line) => line.trim()).filter((line) => line !== "").join(" ");
}

// A template expression is scanned once, each ${...} standing in for a
// non-empty placeholder word. Fragment boundaries cut phrases mid-sentence,
// so a head/middle/tail read alone is not a sentence: the old scan flagged
// "failed" in `${tool} failed. Check the connection.` and "Invalid" in
// `Invalid ${field} input`, both useful on screen. The placeholder keeps a
// substitution from welding two words or erasing a boundary.
const INTERPOLATION = "X";
function templateText(node: ts.TemplateExpression): string {
  let text = node.head.text;
  for (const span of node.templateSpans) text += INTERPOLATION + span.literal.text;
  return text;
}

// Lint one source file; returns `file:line: "phrase"` hits.
function lintSource(file: string, source: string): string[] {
  const hits: string[] = [];
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith("tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node) => {
    // No-substitution templates keep their newlines verbatim, unlike JSX text;
    // only JSX text gets the whitespace normalization.
    let text: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isJsxText(node)) text = jsxText(node.text);
    else if (ts.isTemplateExpression(node)) text = templateText(node);
    if (text !== null && !protocolState(node, text)) {
      for (const phrase of genericSentences(text)) {
        const line = ast.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        hits.push(`${relative(".", file).replaceAll("\\", "/")}:${line}: ${JSON.stringify(phrase)}`);
      }
    }
    // Descending still reaches templates nested inside interpolations; the
    // head/middle/tail fragments themselves are no longer linted alone.
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return hits;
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

  // Regressions from the 2026-11-30 review of d79ba52
  // (.coord/reviews/job-all4-mcp-chat.findings.json, two low findings):
  // JSX text split across source lines and template fragments read as
  // whole sentences. Synthetic sources, no production code involved.
  describe("synthetic scanner cases", () => {
    it("catches a generic phrase wrapped across JSX source lines", () => {
      // JSX renders this as <div>Something went wrong</div>: the newline and
      // indentation are layout, not a sentence boundary.
      const source = 'const v = <div>Something went\n    wrong</div>;\n';
      const hits = lintSource("probe.tsx", source);
      expect(hits, hits.join("\n")).toHaveLength(1);
      expect(hits[0]).toMatch(/probe\.tsx:1: "Something went wrong"/);
    });

    it("keeps a wrapped useful sentence unflagged", () => {
      const source = 'const v = <p>Tool call failed. Check the\n    connection.</p>;\n';
      expect(lintSource("probe.tsx", source)).toEqual([]);
    });

    it("reads a template expression once, with the interpolation as a placeholder", () => {
      // The old scan read the tail " failed. Check the connection." alone and
      // flagged "failed"; the complete sentence names the failed tool.
      const source = "throw new Error(`" + "${tool} failed. Check the connection.`);\n";
      expect(lintSource("probe.ts", source)).toEqual([]);
    });

    it("does not flag a phrase split across a fragment boundary by an interpolation", () => {
      // "Invalid X input" names the field; the old scan flagged the head's "Invalid".
      const source = "const m = `" + "Invalid ${field} input`;\n";
      expect(lintSource("probe.ts", source)).toEqual([]);
    });

    it("still catches a complete generic sentence inside a template", () => {
      const source = "throw new Error(`" + "Something went wrong. ${detail}`);\n";
      const hits = lintSource("probe.ts", source);
      expect(hits, hits.join("\n")).toHaveLength(1);
      expect(hits[0]).toMatch(/"Something went wrong"/);
    });

    it("still catches plain generic strings and single-line JSX text", () => {
      const source = 'const a = "Oops";\nconst b = <div>\n  <span>Unknown error</span>\n</div>;\n';
      const hits = lintSource("probe.tsx", source);
      expect(hits, hits.join("\n")).toHaveLength(2);
    });

    it("preserves the protocol-state exemptions", () => {
      const source = 'switch (s) {\n  case "error":\n  case "failed":\n    break;\n}\nconst r = await fetch(u, { redirect: "error" });\n';
      expect(lintSource("probe.ts", source)).toEqual([]);
    });
  });

  it("has no generic sentences in web sources or server error/message sources", () => {
    const hits: string[] = [];
    // Scan all server literals too: catches errors routed through helpers and
    // providers without a fragile hand-maintained list of HTTP/UI sinks.
    for (const file of [...sources("web/src"), ...sources("server")]) {
      hits.push(...lintSource(file, readFileSync(file, "utf8")));
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });
});