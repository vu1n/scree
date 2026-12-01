import { MagicString } from "magic-string";
import { parseSync, visitorKeys } from "oxc-parser";

export type SiteKind = "function" | "branch";

export interface Site {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly kind: SiteKind;
  readonly label: string;
}

export interface Instrumented {
  readonly code: string;
  readonly sites: ReadonlyArray<Site>;
}

interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

// Counters are read through globalThis on every hit, never through a module-level alias: a
// function hoisted out of a module still mid-evaluation (an import cycle) would meet the alias in
// its temporal dead zone.
const COUNTER = "globalThis.__scree";

// The process-wide state, made by whichever runs first: scree's own coverage module or an
// instrumented module's header.
export const CAPACITY = 1 << 20;
const STATE = `(globalThis.__screeState ??= { counters: new Uint32Array(${CAPACITY}), reached: new Uint8Array(${CAPACITY}), sites: [] })`;

// Inserts a counter at every function entry and every branch arm, without adding a line break,
// so stack traces keep the original line numbers. `base` is the counter index of the first site.
export function instrument(
  source: string,
  file: string,
  base: number,
  // Whether a host instrumented this file: running it then turns coverage-guided search on in that
  // process. A file instrumented by hand, as in a test, counts without changing any search.
  hosted = false,
): Instrumented {
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    throw new Error(`scree: cannot instrument ${file}: ${first?.message ?? "parse error"}`);
  }
  const out = new MagicString(source);
  const sites: Array<Site> = [];
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1);
  const site = (at: number, kind: SiteKind, label: string): string => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((lineStarts[mid] ?? 0) <= at) lo = mid;
      else hi = mid - 1;
    }
    sites.push({ file, line: lo + 1, column: at - (lineStarts[lo] ?? 0) + 1, kind, label });
    return `${COUNTER}[${base + sites.length - 1}]++`;
  };

  // Every insertion happens after the node's children are visited. Opens go in with prependRight
  // and closes with appendLeft, so at a shared offset an outer wrap encloses an inner one and an
  // inner `if` takes its added `else` before an outer brace closes around it.
  const enterBlock = (block: Node, kind: SiteKind, label: string) =>
    out.appendLeft(block.start + 1, `${site(block.start, kind, label)};`);
  const armStatement = (statement: Node, label: string) => {
    if (statement.type === "BlockStatement") return enterBlock(statement, "branch", label);
    out.prependRight(statement.start, `{${site(statement.start, "branch", label)};`);
    out.appendLeft(statement.end, "}");
  };
  const armExpression = (expression: Node, kind: SiteKind, label: string) => {
    out.prependRight(expression.start, `(${site(expression.start, kind, label)}, `);
    out.appendLeft(expression.end, ")");
  };

  const visit = (node: Node, name: string) => {
    if (node.type === "TSModuleDeclaration" && node.declare === true) return;
    const keys = visitorKeys[node.type] ?? [];
    for (const key of keys) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) if (isNode(item)) visit(item, nameOf(node, name));
      } else if (isNode(child)) visit(child, nameOf(node, name));
    }
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const body = node.body;
        if (!isNode(body)) return;
        const label = functionName(node) ?? name;
        if (body.type === "BlockStatement") enterBlock(body, "function", label);
        else armExpression(body, "function", label);
        return;
      }
      case "IfStatement": {
        const consequent = node.consequent as Node;
        armStatement(consequent, `${name}: if, then`);
        if (isNode(node.alternate)) armStatement(node.alternate, `${name}: if, else`);
        else
          out.appendLeft(
            node.end,
            ` else {${site(node.start, "branch", `${name}: if, no else`)};}`,
          );
        return;
      }
      case "ConditionalExpression":
        armExpression(node.consequent as Node, "branch", `${name}: ?, then`);
        armExpression(node.alternate as Node, "branch", `${name}: ?, else`);
        return;
      case "LogicalExpression":
        armExpression(node.right as Node, "branch", `${name}: ${String(node.operator)}, right`);
        return;
      case "AssignmentExpression":
        if (["&&=", "||=", "??="].includes(String(node.operator)))
          armExpression(node.right as Node, "branch", `${name}: ${String(node.operator)}, right`);
        return;
      case "SwitchCase": {
        const label = `${name}: ${isNode(node.test) ? "case" : "default"}`;
        const first = (node.consequent as ReadonlyArray<Node>)[0];
        if (first === undefined) out.appendLeft(node.end, `${site(node.start, "branch", label)};`);
        else out.prependRight(first.start, `${site(first.start, "branch", label)};`);
        return;
      }
      case "CatchClause":
        enterBlock(node.body as Node, "branch", `${name}: catch`);
        return;
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
        armStatement(node.body as Node, `${name}: loop body`);
        return;
    }
  };
  visit(parsed.program as unknown as Node, "<module>");
  // The module registers its own sites when it runs, so the process that runs it can name what it
  // counted even when another process (Vite's server, Node's hooks thread) instrumented it.
  const table = JSON.stringify(sites.map((one) => [one.line, one.column, one.kind, one.label]));
  const header =
    `((s, b, f, t) => { for (let i = 0; i < t.length; i++) s.sites[b + i] = ` +
    `{ file: f, line: t[i][0], column: t[i][1], kind: t[i][2], label: t[i][3] }; ` +
    `globalThis.__scree = s.counters;${hosted ? " s.hosted = true;" : ""} })(${STATE}, ${base}, ${JSON.stringify(file)}, ${table});`;
  // After a shebang line, which must stay first; the header adds no line break either way.
  const shebang = source.startsWith("#!");
  if (shebang && !source.includes("\n")) return { code: out.toString(), sites };
  out.prependLeft(shebang ? source.indexOf("\n") + 1 : 0, header);
  return { code: out.toString(), sites };
}

function functionName(node: Node): string | undefined {
  const id = node.id;
  return isNode(id) && typeof id.name === "string" ? id.name : undefined;
}

// The name a site inside `node` reports: the nearest named function, method or class.
function nameOf(node: Node, outer: string): string {
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
    return functionName(node) ?? outer;
  if (
    (node.type === "MethodDefinition" ||
      node.type === "PropertyDefinition" ||
      node.type === "VariableDeclarator" ||
      node.type === "Property") &&
    isNode(node.key ?? node.id)
  ) {
    const key = (node.key ?? node.id) as Node;
    if (typeof key.name === "string")
      return outer === "<module>" ? key.name : `${outer}.${key.name}`;
  }
  return outer;
}
