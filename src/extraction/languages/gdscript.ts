import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, getPrecedingDocstring } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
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

/** True when a literal string is a Godot Resource Path targeting an indexable .gd, .tscn, .tres, or uid://. */
export function isGdLoadableResourcePath(value: string): boolean {
  if (value.startsWith('res://')) {
    const lower = value.toLowerCase();
    return lower.endsWith('.gd') || lower.endsWith('.tscn') || lower.endsWith('.tres');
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
 * Extract `calls` references from a GDScript `attribute` node (`obj.method(args)` / `a.b().c()`).
 *
 * Once a non-identifier segment (such as `attribute_call` or `call`) appears in the chain,
 * the static receiver prefix is broken so subsequent chained calls emit bare method names
 * rather than falsely keeping an earlier receiver like `a` for `a.b().c()`.
 */
export function extractGdscriptAttributeCalls(
  node: SyntaxNode,
  callerId: string,
  source: string,
  addRef: (ref: UnresolvedReference) => void,
): void {
  const segments: string[] = [];
  let chainBroken = false;
  for (const child of node.namedChildren) {
    if (child.type === 'identifier') {
      if (!chainBroken) {
        segments.push(getNodeText(child, source));
      }
    } else if (child.type === 'attribute_call') {
      const methodNode = child.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
      if (methodNode) {
        const methodName = getNodeText(methodNode, source);
        const first = segments[0];
        let referenceName: string;
        if (
          !chainBroken &&
          (methodName === 'rpc' || methodName === 'rpc_id') &&
          (segments.length >= 2 || (segments.length === 1 && first !== 'self' && first !== 'super'))
        ) {
          // Godot 4 RPC calls (`fn.rpc(...)`, `self.fn.rpc_id(...)`, `obj.fn.rpc(...)`)
          // invoke the preceding callable rather than a method named `rpc` / `rpc_id`.
          const targetSegments =
            first === 'self' || first === 'super' ? segments.slice(1) : segments;
          referenceName = targetSegments.join('.');
        } else {
          referenceName =
            chainBroken || segments.length === 0 || (segments.length === 1 && (first === 'self' || first === 'super'))
              ? methodName
              : `${segments.join('.')}.${methodName}`;
        }
        addRef({
          fromNodeId: callerId,
          referenceName,
          referenceKind: 'calls',
          line: child.startPosition.row + 1,
          column: child.startPosition.column,
        });
      }
      chainBroken = true;
      segments.length = 0;
    } else {
      chainBroken = true;
      segments.length = 0;
    }
  }
}

const GDSCRIPT_BUILTIN_TYPES = new Set([
  'void', 'bool', 'int', 'float', 'String', 'StringName', 'NodePath',
  'Vector2', 'Vector2i', 'Vector3', 'Vector3i', 'Vector4', 'Vector4i',
  'Rect2', 'Rect2i', 'Transform2D', 'Transform3D', 'Plane', 'Quaternion',
  'AABB', 'Basis', 'Projection', 'Color', 'RID', 'Object', 'Callable',
  'Signal', 'Dictionary', 'Array', 'PackedByteArray', 'PackedInt32Array',
  'PackedInt64Array', 'PackedFloat32Array', 'PackedFloat64Array',
  'PackedStringArray', 'PackedVector2Array', 'PackedVector3Array',
  'PackedColorArray', 'PackedVector4Array', 'Variant',
]);

function annotationName(ann: SyntaxNode): string | undefined {
  const id = ann.namedChildren.find((c) => c.type === 'identifier');
  return id?.text;
}

function collectGdscriptAnnotations(node: SyntaxNode): string[] | undefined {
  const names: string[] = [];

  for (let sib = node.previousNamedSibling; sib && sib.type === 'annotation'; sib = sib.previousNamedSibling) {
    const n = annotationName(sib);
    if (n) names.unshift(n);
  }

  for (const child of node.namedChildren) {
    if (child.type === 'annotations') {
      for (const ann of child.namedChildren) {
        if (ann.type === 'annotation') {
          const n = annotationName(ann);
          if (n) names.push(n);
        }
      }
    }
  }

  return names.length > 0 ? names : undefined;
}

function emitTypeReferences(typeNode: SyntaxNode, fromNodeId: string, ctx: ExtractorContext): void {
  if (typeNode.type === 'identifier') {
    const typeName = getNodeText(typeNode, ctx.source);
    if (typeName && !GDSCRIPT_BUILTIN_TYPES.has(typeName)) {
      ctx.addUnresolvedReference({
        fromNodeId,
        referenceName: typeName,
        referenceKind: 'references',
        line: typeNode.startPosition.row + 1,
        column: typeNode.startPosition.column,
      });
    }
    return;
  }
  for (const child of typeNode.namedChildren) {
    emitTypeReferences(child, fromNodeId, ctx);
  }
}

function extractVariableOrConst(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return true;

  const kind = node.type === 'const_statement' ? 'constant' : 'variable';
  const typeNode = getChildByField(node, 'type');
  const valueNode = getChildByField(node, 'value');

  const typeText =
    typeNode && typeNode.type !== 'inferred_type'
      ? getNodeText(typeNode, ctx.source).trim()
      : undefined;
  const initText = valueNode ? getNodeText(valueNode, ctx.source).trim().slice(0, 100) : undefined;
  const signature = typeText
    ? `: ${typeText}${initText ? ` = ${initText}` : ''}`
    : initText;

  const docstring = getPrecedingDocstring(node, ctx.source, gdscriptExtractor.docstringStepOverTypes);
  const created = ctx.createNode(kind, getNodeText(nameNode, ctx.source), node, {
    docstring,
    signature,
  });

  if (created && typeNode && typeNode.type !== 'inferred_type') {
    emitTypeReferences(typeNode, created.id, ctx);
  }
  if (valueNode) {
    ctx.walkInitializer(valueNode, created?.id ?? '');
  }
  return true;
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
  enumTypes: ['enum_definition'],
  enumMemberTypes: ['enumerator'],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: ['call', 'attribute'],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  returnField: 'return_type',
  docstringStepOverTypes: ['annotation'],
  visitNode: (node, ctx) => {
    if (node.type === 'call') {
      const callee = node.namedChildren[0];
      if (callee?.type === 'identifier') {
        const calleeName = getNodeText(callee, ctx.source);
        if (calleeName === 'preload' || calleeName === 'load') {
          const args = getChildByField(node, 'arguments');
          if (args && args.namedChildren.length === 1 && args.namedChildren[0]?.type === 'string') {
            const raw = unquoteGdString(getNodeText(args.namedChildren[0], ctx.source));
            if (raw && isGdLoadableResourcePath(raw)) {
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

    if (node.type === 'signal_statement') {
      const nameNode = getChildByField(node, 'name');
      if (!nameNode) return true;
      const docstring = getPrecedingDocstring(node, ctx.source, gdscriptExtractor.docstringStepOverTypes);
      ctx.createNode('property', getNodeText(nameNode, ctx.source), node, {
        docstring,
        signature: getNodeText(node, ctx.source).trim(),
      });
      return true;
    }
    if (node.type === 'const_statement' || node.type === 'variable_statement') {
      return extractVariableOrConst(node, ctx);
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
  extractModifiers: (node) => collectGdscriptAnnotations(node),
};
