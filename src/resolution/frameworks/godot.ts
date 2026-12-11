/**
 * Godot Framework Resolver
 *
 * Resolves `Autoload Singleton` references declared under `[autoload]` in
 * `project.godot`:
 * - Direct `.gd`-backed entries (stripping any leading `*` singleton prefix)
 * - `.tscn`-backed entries via minimal targeted lookup of the root node's
 *   attached `Script` external resource
 */

import * as fs from 'fs';
import {
  parseTscnContent,
  type ExtResourceEntry,
  type ParsedTscnScene,
} from '../../extraction/godot-scene-extractor';
import type { Edge, Node } from '../../types';
import {
  findGdscriptFileNode,
  findGdscriptProjectRoot,
  findTopLevelGdscriptClass,
  resolveGdscriptFileSupertype,
  resolveGdscriptImportPath,
  resolveGdscriptMethodInHierarchy,
  resolveGdscriptResPath,
} from '../gdscript';
import type { MaybeYield } from '../cooperative-yield';
import type { FrameworkResolver, ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';

const autoloadsByContext = new WeakMap<ResolutionContext, Map<string, Map<string, string>>>();
const tscnCacheByContext = new WeakMap<ResolutionContext, Map<string, ParsedTscnScene | null>>();
const resolvedConnectionsByContext = new WeakMap<ResolutionContext, ResolvedSceneConnection[]>();
const MAX_INHERITANCE_DEPTH = 16;
const MAX_SCENE_INSTANCE_DEPTH = 16;

/** Drop the per-context autoload and scene memos (invoked from ReferenceResolver.clearCaches). */
export function clearGodotAutoloadMemos(context: ResolutionContext): void {
  autoloadsByContext.delete(context);
  tscnCacheByContext.delete(context);
  resolvedConnectionsByContext.delete(context);
}

/**
 * Digest text for `moduleConfigDigest`: only the `[autoload]` section of
 * `project.godot` (or the root-script header of an autoload `.tscn`), so
 * unrelated editor settings don't trigger GDScript re-resolution.
 */
export function godotConfigDigestText(absPath: string): string {
  try {
    const content = fs.readFileSync(absPath, 'utf-8');
    if (absPath.toLowerCase().endsWith('.tscn')) {
      return content.split(/\r?\n/).slice(0, 64).join('\n');
    }
    const out: string[] = [];
    let inAutoload = false;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(';') || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        inAutoload = line === '[autoload]';
        continue;
      }
      if (inAutoload) out.push(line);
    }
    return out.join('\n');
  } catch {
    return '';
  }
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
  context: ResolutionContext
): string | null {
  context.noteModuleConfigFile?.(tscnPath);
  const parsed = parseTscnScene(tscnPath, context);
  const rootScriptRef = parsed?.nodes.get('.')?.scriptRef;
  if (!rootScriptRef) return null;
  return resolveExtRefToFile(rootScriptRef, tscnPath, '.gd', context);
}

/** Parse `[autoload]` entries in `project.godot` into `singletonName -> .gd filePath`. */
export function getAutoloadMap(projectRoot: string, context: ResolutionContext): Map<string, string> {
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
    const targetPath = resolveGdscriptResPath(resourcePath, projectRoot);
    if (!targetPath) continue;

    const lower = targetPath.toLowerCase();
    if (lower.endsWith('.gd')) {
      if (context.fileExists(targetPath)) {
        map.set(name, targetPath);
      }
    } else if (lower.endsWith('.tscn')) {
      const rootScript = resolveTscnRootScript(targetPath, context);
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

  claimsReference(name: string): boolean {
    return /^[A-Za-z_]\w*$/.test(name);
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    if (ref.language !== 'gdscript') return null;

    const projectRoot = findGdscriptProjectRoot(ref.filePath, context);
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

      const visited = new Set<string>();
      let currentFile: string | null = targetFile;
      let target: Node | null = null;
      for (let depth = 0; currentFile && depth < MAX_INHERITANCE_DEPTH; depth++) {
        if (visited.has(currentFile)) break;
        visited.add(currentFile);

        const candidates = context.getNodesInFileNamed
          ? context.getNodesInFileNamed(currentFile, memberName)
          : context.getNodesInFile(currentFile).filter((n) => n.name === memberName);

        target = pickMemberNode(candidates, rest, ref.referenceKind);
        if (target) break;

        const superNode = resolveGdscriptFileSupertype(currentFile, context);
        currentFile = superNode?.filePath ?? null;
      }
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

    const target =
      findTopLevelGdscriptClass(targetFile, context, ref.referenceName) ??
      findGdscriptFileNode(targetFile, context);
    if (!target) return null;

    return {
      original: ref,
      targetNodeId: target.id,
      confidence: 0.9,
      resolvedBy: 'framework',
    };
  },
};

function parseTscnScene(scenePath: string, context: ResolutionContext): ParsedTscnScene | null {
  let cache = tscnCacheByContext.get(context);
  if (!cache) {
    cache = new Map();
    tscnCacheByContext.set(context, cache);
  }
  if (cache.has(scenePath)) return cache.get(scenePath)!;

  const content = context.readFile(scenePath);
  if (!content) {
    cache.set(scenePath, null);
    return null;
  }

  const parsed = parseTscnContent(content);
  cache.set(scenePath, parsed);
  return parsed;
}

function resolveExtRefToFile(
  ref: ExtResourceEntry,
  fromScene: string,
  expectedExt: '.gd' | '.tscn',
  context: ResolutionContext
): string | null {
  const candidates = [ref.path, ref.uid];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = resolveGdscriptImportPath(candidate, fromScene, context);
    if (resolved && resolved.toLowerCase().endsWith(expectedExt) && context.fileExists(resolved)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Trace a `.tscn` node path (such as `.`, `HUD`, or `SubScene/Inner`) to its
 * owning `.gd` script, following instanced child `.tscn` sub-scenes with
 * bounded depth and cycle protection.
 */
export function resolveTscnNodeScript(
  scenePath: string,
  nodePath: string,
  context: ResolutionContext,
  depth = 0,
  visited = new Set<string>()
): string | null {
  if (depth >= MAX_SCENE_INSTANCE_DEPTH) return null;
  const visitKey = `${scenePath}#${nodePath}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const parsed = parseTscnScene(scenePath, context);
  if (!parsed) return null;

  const direct = parsed.nodes.get(nodePath);
  if (direct) {
    if (direct.scriptRef) {
      const scriptFile = resolveExtRefToFile(direct.scriptRef, scenePath, '.gd', context);
      if (scriptFile) return scriptFile;
    }
    if (direct.instanceRef) {
      const subScene = resolveExtRefToFile(direct.instanceRef, scenePath, '.tscn', context);
      if (subScene) {
        return resolveTscnNodeScript(subScene, '.', context, depth + 1, visited);
      }
    }
    return null;
  }

  // Handle paths that traverse into an instanced sub-scene (e.g. `SubScene/InnerNode`).
  if (nodePath !== '.' && nodePath.includes('/')) {
    let slash = nodePath.lastIndexOf('/');
    while (slash > 0) {
      const prefix = nodePath.slice(0, slash);
      const rest = nodePath.slice(slash + 1);
      const prefixNode = parsed.nodes.get(prefix);
      if (prefixNode?.instanceRef && rest) {
        const subScene = resolveExtRefToFile(prefixNode.instanceRef, scenePath, '.tscn', context);
        if (subScene) {
          return resolveTscnNodeScript(subScene, rest, context, depth + 1, visited);
        }
      }
      slash = nodePath.lastIndexOf('/', slash - 1);
    }
  }

  return null;
}

export interface ResolvedSceneConnection {
  sceneFileNode: Node;
  scenePath: string;
  line: number;
  signal: string;
  from: string;
  to: string;
  method: string;
  fromScript: string | null;
  handlerNode: Node;
}

/**
 * Resolve all `.tscn` `[connection]` entries whose target `to` node and handler
 * method resolve across sub-scene instantiation and `extends` chains.
 * Memoized per `ResolutionContext` so scene-connection edges and signal bridging share one pass.
 */
export async function collectResolvedSceneConnections(
  context: ResolutionContext,
  yieldToLoop: MaybeYield
): Promise<ResolvedSceneConnection[]> {
  const cached = resolvedConnectionsByContext.get(context);
  if (cached) return cached;

  const resolved: ResolvedSceneConnection[] = [];

  for (const filePath of context.getAllFiles()) {
    if (!filePath.toLowerCase().endsWith('.tscn')) continue;
    await yieldToLoop();

    const sceneFileNode = findGdscriptFileNode(filePath, context);
    if (!sceneFileNode) continue;

    const parsed = parseTscnScene(filePath, context);
    if (!parsed || parsed.connections.length === 0) continue;

    for (const conn of parsed.connections) {
      const targetScript = resolveTscnNodeScript(filePath, conn.to, context);
      if (!targetScript) continue;

      const handlerNode = resolveGdscriptMethodInHierarchy(targetScript, conn.method, context);
      if (!handlerNode) continue;

      const fromScript = conn.from ? resolveTscnNodeScript(filePath, conn.from, context) : null;
      resolved.push({
        sceneFileNode,
        scenePath: filePath,
        line: conn.line,
        signal: conn.signal,
        from: conn.from,
        to: conn.to,
        method: conn.method,
        fromScript,
        handlerNode,
      });
    }
  }

  resolvedConnectionsByContext.set(context, resolved);
  return resolved;
}

/**
 * Synthesize heuristic `calls` edges from `.tscn` `Scene File`s to resolved
 * `[connection]` handler methods across sub-scene instantiation and `extends` chains.
 */
export async function godotSceneConnectionEdges(
  context: ResolutionContext,
  yieldToLoop: MaybeYield
): Promise<Edge[]> {
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const connections = await collectResolvedSceneConnections(context, yieldToLoop);

  for (const conn of connections) {
    const key = `${conn.sceneFileNode.id}>${conn.handlerNode.id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    edges.push({
      source: conn.sceneFileNode.id,
      target: conn.handlerNode.id,
      kind: 'calls',
      line: conn.line,
      provenance: 'heuristic',
      metadata: {
        synthesizedBy: 'godot-scene-connection',
        registeredAt: `${conn.scenePath}:${conn.line}`,
        signal: conn.signal,
        from: conn.from,
        to: conn.to,
        method: conn.method,
      },
    });
  }

  return edges;
}
