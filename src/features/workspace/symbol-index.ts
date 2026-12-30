import { syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;
type Scope = { from: number; to: number; member: boolean };
type Occurrence = { from: number; scope?: Scope; receiver?: string };
export type SymbolResult = { label: string; positions: number[]; ambiguous: boolean };
export type SymbolIndex = Map<string, number[]>;

const identifier = /[$_\p{ID_Start}][$\p{ID_Continue}]*/gu;
const scopes = new Set([
  "Block", "ClassBody", "InterfaceBody", "ObjectType", "ObjectExpression", "Body", "CompoundStatement",
  "FunctionDeclaration", "FunctionExpression", "MethodDeclaration", "ConstructorDeclaration", "ArrowFunction",
  "FunctionDefinition", "FunctionItem", "LambdaExpression", "ForStatement", "CatchClause", "TryStatement",
]);
const members = new Set(["ClassBody", "InterfaceBody", "ObjectType", "ObjectExpression"]);
const skip = /Comment|String|RegExp|CharacterLiteral/;
const callable = /^(FunctionDeclaration|MethodDeclaration|ConstructorDeclaration|FunctionDefinition|FunctionItem)$/;

export function wordAt(state: EditorState, position: number) {
  const word = state.wordAt(position);
  if (!word) return;
  let { from, to } = word;
  const node = syntaxTree(state).resolveInner(from, 1);
  if (node.from < from && node.to === to && state.sliceDoc(node.from, from) === "$") from = node.from;
  const name = state.sliceDoc(from, to);
  if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name)) return;
  if (skip.test(node.name) || node.name === name) return;
  return { name, from, to };
}

// Keep offsets only. Inspect the syntax of the requested name when resolving a jump.
export async function buildSymbolIndex(doc: Text, cancelled: () => boolean) {
  const index: SymbolIndex = new Map();
  let start = performance.now();
  let count = 0;
  let chunks = 0;
  let offset = 0;
  const cursor = doc.iterRange(0);
  while (!cursor.next().done) {
    const chunk = cursor.value;
    if (++chunks % 512 === 0 && performance.now() - start > 5) {
      await new Promise(requestAnimationFrame);
      if (cancelled()) return;
      start = performance.now();
    }
    for (const match of chunk.matchAll(identifier)) {
      const name = match[0];
      const positions = index.get(name);
      if (positions) positions.push(offset + match.index);
      else index.set(name, [offset + match.index]);
      if (++count > 200_000) throw new Error("Too many identifiers to index. Use Find in this file.");
      if (count % 512 === 0 && performance.now() - start > 5) {
        await new Promise(requestAnimationFrame);
        if (cancelled()) return;
        start = performance.now();
      }
    }
    offset += chunk.length;
  }
  return index;
}

function isDefinition(node: SyntaxNode) {
  if (/^(VariableDefinition|PropertyDefinition|TypeDefinition|Definition|BoundIdentifier)$/.test(node.name)) {
    return true;
  }
  const parent = node.parent;
  if (!parent) return false;
  if (/^(FunctionDefinition|ClassDefinition|StructItem|EnumItem|TypeItem)$/.test(parent.name)) {
    return node.prevSibling?.name === "def" || node.prevSibling?.name === "class" || node.name === "TypeIdentifier";
  }
  if (node.name === "VariableName") {
    if (parent.name === "ParamList") return node.prevSibling?.name !== "AssignOp";
    return parent.name === "AssignStatement" && node.from === parent.from;
  }
  if (node.name !== "Identifier") return false;
  if (/^(FunctionDeclarator|InitDeclarator)$/.test(parent.name)) return node.from === parent.from;
  return /^(ParameterDeclaration|Declaration|FunctionDeclaration|ClassDeclaration)$/.test(parent.name);
}

function enclosingScope(node: SyntaxNode, length: number): Scope {
  let owner = node.parent;
  // The method name belongs to the enclosing class, its parameters belong to the method.
  if (owner?.name === "FunctionDeclarator") owner = owner.parent;
  if (owner && callable.test(owner.name)) owner = owner.parent;
  while (owner && !scopes.has(owner.name)) owner = owner.parent;
  if (!owner) return { from: 0, to: length, member: false };
  return { from: owner.from, to: owner.to, member: members.has(owner.name) };
}

function candidates(use: Occurrence, definitions: Occurrence[]) {
  const explicit = use.receiver === "this" || use.receiver === "self";
  if (use.receiver && !explicit) return definitions.filter((item) => item.scope?.member);
  let size = Infinity;
  const closest: Occurrence[] = [];
  for (const item of definitions) {
    const scope = item.scope!;
    if (explicit && !scope.member) continue;
    if (use.from < scope.from || use.from >= scope.to) continue;
    const width = scope.to - scope.from;
    if (width > size) continue;
    if (width < size) closest.length = 0;
    size = width;
    closest.push(item);
  }
  return closest;
}

export function resolveSymbol(state: EditorState, offsets: number[], origin: number, usages: boolean): SymbolResult {
  // Avoid a long synchronous scope analysis for very common identifiers in generated files.
  if (offsets.length > 5000) {
    return { label: "Occurrences", positions: offsets.filter((from) => from !== origin), ambiguous: true };
  }
  const tree = syntaxTree(state);
  const occurrences: Occurrence[] = [];
  for (const from of offsets) {
    const node = tree.resolveInner(from, 1);
    if (skip.test(node.name)) continue;
    const scope = isDefinition(node) ? enclosingScope(node, state.doc.length) : undefined;
    const prefix = state.sliceDoc(Math.max(0, from - 64), from);
    const receiver = /([\w$]+)\s*\??\.\s*$/.exec(prefix)?.[1];
    occurrences.push({ from, scope, receiver });
  }
  const source = occurrences.find((item) => item.from === origin);
  const definitions = occurrences.filter((item) => item.scope);
  const targets = source?.scope ? [source] : source ? candidates(source, definitions) : [];
  if (!targets.length || definitions.length * occurrences.length > 250_000) {
    const positions = occurrences.filter((item) => item.from !== origin).map((item) => item.from);
    return { label: "Occurrences", positions, ambiguous: true };
  }
  if (!source?.scope && !usages) {
    const ambiguous = targets.length > 1 || Boolean(source?.receiver && !["self", "this"].includes(source.receiver));
    const positions = targets.map((item) => item.from);
    return { label: ambiguous ? "Possible declarations" : "Declaration", positions, ambiguous };
  }
  const positions: number[] = [];
  let ambiguous = targets.length > 1;
  for (const item of occurrences) {
    if (item.scope || (!usages && item.from === origin)) continue;
    const matches = candidates(item, definitions);
    if (!matches.some((match) => targets.includes(match))) continue;
    if (matches.length > 1 || (item.receiver && !["self", "this"].includes(item.receiver))) ambiguous = true;
    positions.push(item.from);
  }
  return { label: ambiguous ? "Possible usages" : "Usages", positions, ambiguous };
}
