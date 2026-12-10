import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';
import type { UnresolvedReference } from '../../types';

/** Strip surrounding single, double, or triple quotes from a GDScript string literal. */
export function unquoteGdString(text: string): string | null {
  if (
    (text.startsWith('"""') && text.endsWith('"""') && text.length >= 6) ||
    (text.startsWith("'''") && text.endsWith("'''") && text.length >= 6)
  ) {
    return text.slice(3, -3);
  }
  if (
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2) ||
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2)
  ) {
    return text.slice(1, -1);
  }
  return null;
}

/** True when a literal string is a Godot Resource Path targeting a .gd script or uid://. */
export function isGdScriptResourcePath(value: string): boolean {
  if (value.startsWith('res://')) {
    return value.toLowerCase().endsWith('.gd');
  }
  if (value.startsWith('uid://')) {
    return value.length > 6 && !/\s/.test(value);
  }
  return false;
}

/** Emit `extends` (and `imports` for path-based extends) from a GDScript `extends_statement`. */
export function emitGdscriptExtendsRefs(
  node: SyntaxNode,
  fromNodeId: string,
  fileNodeId: string,
  source: string,
  addRef: (ref: UnresolvedReference) => void,
): void {
  const line = node.startPosition.row + 1;
  const column = node.startPosition.column;
  for (const child of node.namedChildren) {
    if (child.type === 'string') {
      const raw = unquoteGdString(getNodeText(child, source));
      if (raw && isGdScriptResourcePath(raw)) {
        addRef({ fromNodeId: fileNodeId, referenceName: raw, referenceKind: 'imports', line, column });
        addRef({ fromNodeId, referenceName: raw, referenceKind: 'extends', line, column });
      }
      return;
    }
    if (child.type === 'type' || child.type === 'identifier' || child.type === 'attribute') {
      const target = getNodeText(child, source).replace(/\s+/g, '');
      if (target) {
        addRef({ fromNodeId, referenceName: target, referenceKind: 'extends', line, column });
      }
      return;
    }
  }
}

/**
 * Minimal GDScript (Godot 4) extractor.
 *
 * Keeps all GDScript constructs mapped onto existing CodeGraph NodeKind /
 * EdgeKind values (ADR-0001) on the TS/WASM path (ADR-0002).
 */
export const gdscriptExtractor: LanguageExtractor = {
  functionTypes: ['function_definition'],
  classTypes: ['class_definition'],
  methodTypes: ['function_definition'],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: ['call', 'attribute'],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  returnField: 'return_type',
  visitNode: (node, ctx) => {
    if (node.type === 'call') {
      const callee = node.namedChildren[0];
      if (callee?.type === 'identifier') {
        const calleeName = getNodeText(callee, ctx.source);
        if (calleeName === 'preload' || calleeName === 'load') {
          const args = getChildByField(node, 'arguments');
          if (args && args.namedChildren.length === 1 && args.namedChildren[0]?.type === 'string') {
            const raw = unquoteGdString(getNodeText(args.namedChildren[0], ctx.source));
            if (raw && isGdScriptResourcePath(raw)) {
              const fileNodeId = ctx.nodeStack[0] ?? ctx.nodeStack[ctx.nodeStack.length - 1];
              if (fileNodeId) {
                ctx.addUnresolvedReference({
                  fromNodeId: fileNodeId,
                  referenceName: raw,
                  referenceKind: 'imports',
                  line: node.startPosition.row + 1,
                  column: node.startPosition.column,
                });
              }
            }
          } else if (args) {
            for (const arg of args.namedChildren) {
              ctx.visitNode(arg);
            }
          }
          return true;
        }
      }
      return false;
    }

    if (node.type === 'extends_statement') {
      const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
      const fileNodeId = ctx.nodeStack[0] ?? fromNodeId;
      if (fromNodeId && fileNodeId) {
        emitGdscriptExtendsRefs(node, fromNodeId, fileNodeId, ctx.source, ctx.addUnresolvedReference);
      }
      return true;
    }

    if (node.type !== 'source') return false;
    const classNameStmt = node.namedChildren.find((c) => c.type === 'class_name_statement');
    if (!classNameStmt) return false;
    const nameNode = getChildByField(classNameStmt, 'name');
    if (!nameNode) return false;

    const classNode = ctx.createNode('class', getNodeText(nameNode, ctx.source), node, {
      isExported: true,
    });
    if (!classNode) return false;

    ctx.pushScope(classNode.id);
    try {
      for (const child of node.namedChildren) {
        ctx.visitNode(child);
      }
    } finally {
      ctx.popScope();
    }
    return true;
  },
  getSignature: (node, source) => {
    const params = getChildByField(node, 'parameters');
    const returnType = getChildByField(node, 'return_type');
    if (!params) return undefined;
    let sig = getNodeText(params, source);
    if (returnType) {
      sig += ' -> ' + getNodeText(returnType, source);
    }
    return sig;
  },
  isStatic: (node) => node.namedChildren.some((c) => c.type === 'static_keyword'),
};
