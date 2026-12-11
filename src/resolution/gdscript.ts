/**
 * GDScript (Godot 4) resolution helpers.
 *
 * Keeps Godot project-root discovery, `res://` / `uid://` Resource Path
 * resolution, top-level Script Class / file-node lookups, and top-level
 * `extends` hierarchy walking isolated from shared resolution files.
 */

import * as path from 'path';
import type { Node } from '../types';
import type { ResolutionContext } from './types';

const gdscriptProjectRoots = new WeakMap<ResolutionContext, Map<string, string | null>>();
const gdscriptUidIndexes = new WeakMap<ResolutionContext, Map<string, string[]>>();
const gdscriptFileSupertypes = new WeakMap<ResolutionContext, Map<string, Node | null>>();

/** Drop all per-context GDScript memos (invoked from ReferenceResolver.clearCaches). */
export function clearGdscriptMemos(context: ResolutionContext): void {
  gdscriptProjectRoots.delete(context);
  gdscriptUidIndexes.delete(context);
  gdscriptFileSupertypes.delete(context);
}

/** Find the nearest enclosing directory containing `project.godot` for a file path. */
export function findGdscriptProjectRoot(fromFile: string, context: ResolutionContext): string | null {
  let memo = gdscriptProjectRoots.get(context);
  if (!memo) {
    memo = new Map();
    gdscriptProjectRoots.set(context, memo);
  }
  const normalized = fromFile.replace(/\\/g, '/');
  const startDir = path.posix.dirname(normalized);
  const cached = memo.get(startDir);
  if (cached !== undefined || memo.has(startDir)) return cached ?? null;

  let dir = startDir;
  let found: string | null = null;
  while (true) {
    const marker = dir === '.' || dir === '' ? 'project.godot' : `${dir}/project.godot`;
    if (context.fileExists(marker)) {
      found = dir === '.' ? '' : dir;
      break;
    }
    if (dir === '.' || dir === '') break;
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  memo.set(startDir, found);
  return found;
}

/** Build or return the per-context `uid://...` -> `.gd` file paths index from `*.gd.uid` sidecars. */
function gdscriptUidIndex(context: ResolutionContext): Map<string, string[]> {
  let index = gdscriptUidIndexes.get(context);
  if (index) return index;
  index = new Map();
  const addUid = (uid: string, file: string): void => {
    if (!uid.startsWith('uid://')) return;
    const list = index!.get(uid);
    if (list) list.push(file);
    else index!.set(uid, [file]);
  };
  for (const file of context.getAllFiles()) {
    const lower = file.toLowerCase();
    if (!lower.endsWith('.gd') && !lower.endsWith('.tscn') && !lower.endsWith('.tres')) continue;
    const uidContent = context.readFile(`${file}.uid`);
    if (uidContent) {
      addUid(uidContent.trim(), file);
      continue;
    }
    if (lower.endsWith('.tscn') || lower.endsWith('.tres')) {
      const content = context.readFile(file);
      if (!content) continue;
      const newlineIdx = content.indexOf('\n');
      const header = newlineIdx >= 0 ? content.slice(0, newlineIdx) : content;
      const uidMatch = header.match(/\buid\s*=\s*"([^"]+)"/);
      if (uidMatch?.[1]) addUid(uidMatch[1], file);
    }
  }
  gdscriptUidIndexes.set(context, index);
  return index;
}

/** Resolve a Godot `res://` path relative to `projectRoot` ('' for repo root). */
export function resolveGdscriptResPath(resPath: string, projectRoot: string): string | null {
  if (!resPath.startsWith('res://')) return null;
  const rel = path.posix.normalize(resPath.slice('res://'.length).replace(/^\/+/, ''));
  if (!rel || rel === '.' || rel.startsWith('..')) return null;
  return projectRoot ? `${projectRoot}/${rel}` : rel;
}

/** Resolve Godot `res://` and `uid://` Resource Paths to indexed `.gd` files. */
export function resolveGdscriptImportPath(
  importPath: string,
  fromFile: string,
  context: ResolutionContext
): string | null {
  if (importPath.startsWith('res://')) {
    const lower = importPath.toLowerCase();
    if (!lower.endsWith('.gd') && !lower.endsWith('.tscn') && !lower.endsWith('.tres')) return null;
    const root = findGdscriptProjectRoot(fromFile, context) ?? '';
    const candidate = resolveGdscriptResPath(importPath, root);
    return candidate && context.fileExists(candidate) ? candidate : null;
  }

  if (importPath.startsWith('uid://')) {
    const matches = gdscriptUidIndex(context).get(importPath.trim());
    if (!matches || matches.length === 0) return null;
    if (matches.length === 1) return matches[0]!;
    const root = findGdscriptProjectRoot(fromFile, context);
    if (root !== null) {
      const prefix = root ? `${root}/` : '';
      const inRoot = matches.find((m) => prefix === '' || m.startsWith(prefix));
      if (inRoot) return inRoot;
    }
    return matches[0]!;
  }

  return null;
}

/**
 * Find the exported top-level `Script Class` (`class_name`) declared in `filePath`
 * using the indexed exported-nodes query instead of scanning all nodes in the file.
 */
export function findTopLevelGdscriptClass(
  filePath: string,
  context: ResolutionContext,
  preferredName?: string
): Node | null {
  const exported = context.getExportedNodesInFile
    ? context.getExportedNodesInFile(filePath)
    : context.getNodesInFile(filePath);
  let fallback: Node | null = null;
  for (const n of exported) {
    if (n.kind === 'class' && !n.qualifiedName.includes('::') && n.isExported) {
      if (preferredName && n.name === preferredName) return n;
      if (!fallback) fallback = n;
    }
  }
  return fallback;
}

/**
 * Find the `file` node for `filePath` via the indexed name lookup
 * rather than scanning every node in the file.
 */
export function findGdscriptFileNode(filePath: string, context: ResolutionContext): Node | null {
  const basename = path.posix.basename(filePath.replace(/\\/g, '/'));
  const candidates = context.getNodesInFileNamed
    ? context.getNodesInFileNamed(filePath, basename)
    : context.getNodesInFile(filePath);
  return candidates.find((n) => n.kind === 'file') ?? null;
}

/**
 * Resolve the direct supertype node declared by a `.gd` file's top-level `extends`
 * statement (either a `Script Class` / inner class node or an `Anonymous Script`
 * `file` node). Returns `null` for `Engine Built-in Class` targets or missing parents.
 */
export function resolveGdscriptFileSupertype(
  filePath: string,
  context: ResolutionContext
): Node | null {
  let memo = gdscriptFileSupertypes.get(context);
  if (!memo) {
    memo = new Map();
    gdscriptFileSupertypes.set(context, memo);
  }
  if (memo.has(filePath)) return memo.get(filePath)!;

  let found: Node | null = null;
  const lines = context.getFileLines
    ? context.getFileLines(filePath)
    : context.readFile(filePath)?.split('\n') ?? null;

  if (lines) {
    for (const line of lines) {
      if (/^\s*(?:(?:static\s+)?func|var|const|signal|enum|class)\b/.test(line)) break;

      const pathMatch = /\bextends\s+(['"])((?:res|uid):\/\/[^'"]+)\1/.exec(line);
      if (pathMatch?.[2]) {
        const targetFile = resolveGdscriptImportPath(pathMatch[2], filePath, context);
        if (targetFile && targetFile !== filePath) {
          found =
            findTopLevelGdscriptClass(targetFile, context) ??
            findGdscriptFileNode(targetFile, context);
        }
        break;
      }

      const idMatch = /^\s*(?:class_name\s+\w+\s*;\s*)?extends\s+([A-Za-z_][\w.]*)/.exec(line);
      if (idMatch?.[1]) {
        const raw = idMatch[1];
        const parts = raw.split('.');
        const leaf = parts[parts.length - 1]!;
        const candidates = context.getNodesByName(leaf).filter(
          (n) => n.language === 'gdscript' && n.kind === 'class'
        );
        if (parts.length > 1) {
          const suffix = parts.join('::');
          found =
            candidates.find((n) => n.qualifiedName === suffix || n.qualifiedName.endsWith(`::${suffix}`)) ??
            null;
        } else {
          found =
            candidates.find((n) => !n.qualifiedName.includes('::') && n.isExported) ??
            null;
        }
        break;
      }
    }
  }

  memo.set(filePath, found);
  return found;
}

const MAX_GDSCRIPT_INHERITANCE_DEPTH = 16;

/**
 * Walk a `.gd` script's `extends` chain (bounded by `MAX_GDSCRIPT_INHERITANCE_DEPTH`
 * with cycle protection) to locate a callable (`method` or `function`) named `methodName`.
 * Prefers top-level or top-level `Script Class` methods over inner-class methods.
 */
export function resolveGdscriptMethodInHierarchy(
  scriptPath: string,
  methodName: string,
  context: ResolutionContext
): Node | null {
  const visited = new Set<string>();
  let currentFile: string | null = scriptPath;

  for (let depth = 0; currentFile && depth < MAX_GDSCRIPT_INHERITANCE_DEPTH; depth++) {
    if (visited.has(currentFile)) break;
    visited.add(currentFile);

    const candidates = (
      context.getNodesInFileNamed
        ? context.getNodesInFileNamed(currentFile, methodName)
        : context.getNodesInFile(currentFile).filter((n) => n.name === methodName)
    ).filter((n) => n.kind === 'method' || n.kind === 'function');

    if (candidates.length > 0) {
      const topClass = findTopLevelGdscriptClass(currentFile, context);
      const preferred =
        candidates.find((n) => !n.qualifiedName.includes('::')) ??
        (topClass
          ? candidates.find((n) => n.qualifiedName === `${topClass.name}::${methodName}`)
          : undefined) ??
        candidates[0]!;
      return preferred;
    }

    const superNode = resolveGdscriptFileSupertype(currentFile, context);
    currentFile = superNode?.filePath ?? null;
  }

  return null;
}
