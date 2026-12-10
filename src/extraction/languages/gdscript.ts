import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, getPrecedingDocstring } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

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
