/**
 * Godot Framework Resolver
 *
 * Resolves `Autoload Singleton` references declared under `[autoload]` in
 * `project.godot`:
 * - Direct `.gd`-backed entries (stripping any leading `*` singleton prefix)
 * - `.tscn`-backed entries via minimal targeted lookup of the root node's
 *   attached `Script` external resource
 */

import * as path from 'path';
import type { Node } from '../../types';
import type { FrameworkResolver, ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';

const projectRootsByContext = new WeakMap<ResolutionContext, Map<string, string | null>>();
const autoloadsByContext = new WeakMap<ResolutionContext, Map<string, Map<string, string>>>();

/** Find the nearest enclosing directory containing `project.godot` for a file path. */
function findGodotProjectRoot(fromFile: string, context: ResolutionContext): string | null {
  let memo = projectRootsByContext.get(context);
  if (!memo) {
    memo = new Map();
    projectRootsByContext.set(context, memo);
  }
  const normalized = fromFile.replace(/\\/g, '/');
  const startDir = path.posix.dirname(normalized);
  if (memo.has(startDir)) return memo.get(startDir) ?? null;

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

/** Resolve a Godot `res://` path relative to `projectRoot` ('' for repo root). */
function resolveResPath(resPath: string, projectRoot: string): string | null {
  if (!resPath.startsWith('res://')) return null;
  const rel = path.posix.normalize(resPath.slice('res://'.length).replace(/^\/+/, ''));
  if (!rel || rel === '.' || rel.startsWith('..')) return null;
  return projectRoot ? `${projectRoot}/${rel}` : rel;
}

/** Strip matching surrounding single or double quotes from an INI/scene string. */
function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Extract the `.gd` script attached to the root `[node ...]` of a `.tscn` scene.
 * Returns `null` when the scene is missing, has no root script, or points to a non-`.gd` resource.
 */
function resolveTscnRootScript(
  tscnPath: string,
  projectRoot: string,
  context: ResolutionContext
): string | null {
  context.noteModuleConfigFile?.(tscnPath);
  const content = context.readFile(tscnPath);
  if (!content) return null;

  const scriptResources = new Map<string, string>();
  let inRootNode = false;
  let seenFirstNode = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;

    if (line.startsWith('[')) {
      if (line.startsWith('[ext_resource ')) {
        const typeMatch = line.match(/\btype\s*=\s*"([^"]+)"/);
        const pathMatch = line.match(/\bpath\s*=\s*"([^"]+)"/);
        const idMatch = line.match(/\bid\s*=\s*(?:"([^"]+)"|(\d+))/);
        if (typeMatch?.[1] === 'Script' && pathMatch?.[1] && (idMatch?.[1] || idMatch?.[2])) {
          const id = (idMatch[1] ?? idMatch[2])!;
          scriptResources.set(id, pathMatch[1]);
        }
        inRootNode = false;
        continue;
      }

      if (line.startsWith('[node ')) {
        if (!seenFirstNode) {
          seenFirstNode = true;
          inRootNode = !/\bparent\s*=/.test(line);
        } else {
          inRootNode = false;
        }
        continue;
      }

      inRootNode = false;
      continue;
    }

    if (!inRootNode) continue;

    const scriptMatch = line.match(/^script\s*=\s*ExtResource\(\s*(?:"([^"]+)"|(\d+))\s*\)/);
    if (scriptMatch) {
      const id = (scriptMatch[1] ?? scriptMatch[2])!;
      const resPath = scriptResources.get(id);
      if (!resPath) return null;
      const resolved = resolveResPath(resPath, projectRoot);
      if (resolved && resolved.toLowerCase().endsWith('.gd') && context.fileExists(resolved)) {
        return resolved;
      }
      return null;
    }
  }

  return null;
}

/** Parse `[autoload]` entries in `project.godot` into `singletonName -> .gd filePath`. */
function getAutoloadMap(projectRoot: string, context: ResolutionContext): Map<string, string> {
  let perRoot = autoloadsByContext.get(context);
  if (!perRoot) {
    perRoot = new Map();
    autoloadsByContext.set(context, perRoot);
  }
  const existing = perRoot.get(projectRoot);
  if (existing) return existing;

  const map = new Map<string, string>();
  perRoot.set(projectRoot, map);

  const projectGodotPath = projectRoot ? `${projectRoot}/project.godot` : 'project.godot';
  context.noteModuleConfigFile?.(projectGodotPath);
  const content = context.readFile(projectGodotPath);
  if (!content) return map;

  let inAutoload = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;

    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      inAutoload = sectionMatch[1]!.trim() === 'autoload';
      continue;
    }
    if (!inAutoload) continue;

    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const name = unquote(line.slice(0, eqIdx));
    const rawValue = unquote(line.slice(eqIdx + 1));
    if (!name || !rawValue) continue;

    const resourcePath = rawValue.startsWith('*') ? rawValue.slice(1) : rawValue;
    const targetPath = resolveResPath(resourcePath, projectRoot);
    if (!targetPath) continue;

    const lower = targetPath.toLowerCase();
    if (lower.endsWith('.gd')) {
      if (context.fileExists(targetPath)) {
        map.set(name, targetPath);
      }
    } else if (lower.endsWith('.tscn')) {
      const rootScript = resolveTscnRootScript(targetPath, projectRoot, context);
      if (rootScript) {
        map.set(name, rootScript);
      }
    }
  }

  return map;
}

/** Pick the best matching target node in `targetFile` for a member name. */
function pickMemberNode(
  nodes: Node[],
  rest: string,
  refKind: UnresolvedRef['referenceKind']
): Node | null {
  if (nodes.length === 0) return null;

  if (rest.includes('.')) {
    const suffix = `::${rest.replace(/\./g, '::')}`;
    const qMatch = nodes.find((n) => n.qualifiedName.endsWith(suffix));
    if (qMatch) return qMatch;
  }

  if (refKind === 'calls') {
    const callable = nodes.find((n) => n.kind === 'method' || n.kind === 'function');
    if (callable) return callable;
  }

  return nodes[0] ?? null;
}

export const godotResolver: FrameworkResolver = {
  name: 'godot',
  languages: ['gdscript'],

  detect(context: ResolutionContext): boolean {
    return (
      context.fileExists('project.godot') ||
      context.getAllFiles().some((f) => f.toLowerCase().endsWith('.gd'))
    );
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    if (ref.language !== 'gdscript') return null;

    const projectRoot = findGodotProjectRoot(ref.filePath, context);
    if (projectRoot === null) return null;

    const autoloads = getAutoloadMap(projectRoot, context);
    if (autoloads.size === 0) return null;

    const dotIdx = ref.referenceName.indexOf('.');
    if (dotIdx > 0) {
      const singletonName = ref.referenceName.slice(0, dotIdx);
      const rest = ref.referenceName.slice(dotIdx + 1);
      const targetFile = autoloads.get(singletonName);
      if (!targetFile || !rest) return null;

      const lastDot = rest.lastIndexOf('.');
      const memberName = lastDot >= 0 ? rest.slice(lastDot + 1) : rest;
      const candidates = context.getNodesInFileNamed
        ? context.getNodesInFileNamed(targetFile, memberName)
        : context.getNodesInFile(targetFile).filter((n) => n.name === memberName);

      const target = pickMemberNode(candidates, rest, ref.referenceKind);
      if (!target) return null;

      return {
        original: ref,
        targetNodeId: target.id,
        confidence: 0.95,
        resolvedBy: 'framework',
      };
    }

    // Bare singleton reference (e.g. type annotation `var bus: EventBus`).
    const targetFile = autoloads.get(ref.referenceName);
    if (!targetFile) return null;

    const fileNodes = context.getNodesInFile(targetFile);
    const target =
      fileNodes.find((n) => n.kind === 'class' && n.name === ref.referenceName) ??
      fileNodes.find((n) => n.kind === 'class') ??
      fileNodes.find((n) => n.kind === 'file');
    if (!target) return null;

    return {
      original: ref,
      targetNodeId: target.id,
      confidence: 0.9,
      resolvedBy: 'framework',
    };
  },
};
