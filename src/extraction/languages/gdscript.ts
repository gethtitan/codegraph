import { getNodeText, getChildByField } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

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
