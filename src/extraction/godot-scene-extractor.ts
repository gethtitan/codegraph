import { ExtractionError, ExtractionResult, Node, ReferenceKind, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';

export interface ExtResourceEntry {
  type: string;
  path?: string;
  uid?: string;
}

export interface TscnNodeInfo {
  scriptRef?: ExtResourceEntry;
  scriptLine?: number;
  scriptCol?: number;
  instanceRef?: ExtResourceEntry;
  instanceLine?: number;
  instanceCol?: number;
}

export interface TscnConnectionEntry {
  signal: string;
  from: string;
  to: string;
  method: string;
  line: number;
}

export interface ParsedTscnScene {
  nodes: Map<string, TscnNodeInfo>;
  connections: TscnConnectionEntry[];
}

const EXT_RESOURCE_TYPE_RE = /\btype\s*=\s*"([^"]+)"/;
const EXT_RESOURCE_PATH_RE = /\bpath\s*=\s*"([^"]+)"/;
const EXT_RESOURCE_UID_RE = /\buid\s*=\s*"([^"]+)"/;
const EXT_RESOURCE_ID_RE = /\bid\s*=\s*(?:"([^"]+)"|(\d+))/;
const GD_RESOURCE_SCRIPT_CLASS_RE = /\bscript_class\s*=\s*"([^"]+)"/;
const NODE_NAME_RE = /\bname\s*=\s*"([^"]+)"/;
const NODE_PARENT_RE = /\bparent\s*=\s*"([^"]+)"/;
const NODE_INSTANCE_RE = /\binstance\s*=\s*ExtResource\(\s*(?:"([^"]+)"|(\d+))\s*\)/;
const SCRIPT_ASSIGN_RE = /^\s*script\s*=\s*ExtResource\(\s*(?:"([^"]+)"|(\d+))\s*\)/;
const CONN_SIGNAL_RE = /\bsignal\s*=\s*"([^"]+)"/;
const CONN_FROM_RE = /\bfrom\s*=\s*"([^"]+)"/;
const CONN_TO_RE = /\bto\s*=\s*"([^"]+)"/;
const CONN_METHOD_RE = /\bmethod\s*=\s*"([^"]+)"/;

function parseExtResource(line: string): { id: string; entry: ExtResourceEntry } | null {
  const idMatch = line.match(EXT_RESOURCE_ID_RE);
  const id = idMatch?.[1] ?? idMatch?.[2];
  if (!id) return null;
  const typeMatch = line.match(EXT_RESOURCE_TYPE_RE);
  const pathMatch = line.match(EXT_RESOURCE_PATH_RE);
  const uidMatch = line.match(EXT_RESOURCE_UID_RE);
  return {
    id,
    entry: {
      type: typeMatch?.[1] ?? '',
      path: pathMatch?.[1],
      uid: uidMatch?.[1],
    },
  };
}

function isGdScriptExtResource(entry: ExtResourceEntry): boolean {
  if (entry.path) {
    if (entry.path.startsWith('uid://')) {
      return entry.type === 'Script';
    }
    return entry.path.toLowerCase().endsWith('.gd');
  }
  return entry.type === 'Script' && Boolean(entry.uid?.startsWith('uid://'));
}

/**
 * Parse a `.tscn` file into its node map (with attached script / instanced scene refs)
 * and `[connection]` entries in a single linear pass.
 */
export function parseTscnContent(source: string): ParsedTscnScene {
  const extResources = new Map<string, ExtResourceEntry>();
  const nodes = new Map<string, TscnNodeInfo>();
  const connections: TscnConnectionEntry[] = [];
  let currentNode: TscnNodeInfo | null = null;

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    const lineNum = i + 1;

    if (line.startsWith('[')) {
      currentNode = null;

      if (line.startsWith('[ext_resource ')) {
        const parsed = parseExtResource(line);
        if (parsed) extResources.set(parsed.id, parsed.entry);
        continue;
      }

      if (line.startsWith('[node ')) {
        const name = line.match(NODE_NAME_RE)?.[1];
        const parent = line.match(NODE_PARENT_RE)?.[1];
        const isRoot = nodes.size === 0 || !parent;
        const nodePath = isRoot ? '.' : parent === '.' ? (name ?? '.') : `${parent}/${name ?? ''}`;
        const instMatch = line.match(NODE_INSTANCE_RE);
        const instId = instMatch?.[1] ?? instMatch?.[2];
        const info: TscnNodeInfo = {};
        if (instId) {
          const entry = extResources.get(instId);
          if (entry) {
            info.instanceRef = entry;
            info.instanceLine = lineNum;
            info.instanceCol = Math.max(0, rawLine.indexOf('ExtResource'));
          }
        }
        nodes.set(nodePath, info);
        currentNode = info;
        continue;
      }

      if (line.startsWith('[connection ')) {
        const to = line.match(CONN_TO_RE)?.[1];
        const method = line.match(CONN_METHOD_RE)?.[1];
        if (to && method) {
          connections.push({
            signal: line.match(CONN_SIGNAL_RE)?.[1] ?? '',
            from: line.match(CONN_FROM_RE)?.[1] ?? '',
            to,
            method,
            line: lineNum,
          });
        }
        continue;
      }

      continue;
    }

    if (currentNode) {
      const scriptMatch = line.match(SCRIPT_ASSIGN_RE);
      const scriptId = scriptMatch?.[1] ?? scriptMatch?.[2];
      if (scriptId) {
        const entry = extResources.get(scriptId);
        if (entry) {
          currentNode.scriptRef = entry;
          currentNode.scriptLine = lineNum;
          currentNode.scriptCol = Math.max(0, rawLine.indexOf('ExtResource'));
        }
      }
    }
  }

  return { nodes, connections };
}

/**
 * Return true if a `.tres` file is a script-backed `Custom Resource` rather than
 * a pure engine asset (`Theme`, `TileSet`, `Animation`, `StyleBoxFlat`, etc.).
 *
 * Scans header sections without splitting the full file and exits early once
 * `script_class` is seen or after `[ext_resource]` headers when no `.gd` script
 * resource exists, skipping large pure-asset bodies cheaply.
 */
export function isCustomResourceTres(source: string): boolean {
  const gdScriptExtIds = new Set<string>();
  let inResourceSection = false;
  let pos = 0;
  const len = source.length;

  while (pos < len) {
    let nl = source.indexOf('\n', pos);
    if (nl < 0) nl = len;
    const rawLine = source.slice(pos, nl);
    pos = nl + 1;

    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;

    if (line.startsWith('[')) {
      if (line.startsWith('[gd_resource ')) {
        const clsMatch = line.match(GD_RESOURCE_SCRIPT_CLASS_RE);
        if (clsMatch?.[1]) return true;
        inResourceSection = false;
        continue;
      }

      if (line.startsWith('[ext_resource ')) {
        const parsed = parseExtResource(line);
        if (parsed && isGdScriptExtResource(parsed.entry)) {
          gdScriptExtIds.add(parsed.id);
        }
        inResourceSection = false;
        continue;
      }

      // Leaving `[resource]` without finding a `.gd` script assignment.
      if (inResourceSection) return false;
      // Past `[gd_resource]` / `[ext_resource]` headers with no `.gd` script resource: skip body.
      if (gdScriptExtIds.size === 0) return false;

      inResourceSection = line === '[resource]';
      continue;
    }

    if (!inResourceSection) continue;

    const scriptMatch = line.match(SCRIPT_ASSIGN_RE);
    const scriptExtId = scriptMatch?.[1] ?? scriptMatch?.[2];
    if (scriptExtId && gdScriptExtIds.has(scriptExtId)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolve the preferred `res://` or `uid://` target string from an `[ext_resource]` entry.
 */
function resolveExtResourceTarget(entry: ExtResourceEntry): string | null {
  if (entry.path && (entry.path.startsWith('res://') || entry.path.startsWith('uid://'))) {
    return entry.path;
  }
  if (entry.uid && entry.uid.startsWith('uid://')) {
    return entry.uid;
  }
  return null;
}

/**
 * Coarse file-level extractor for Godot `.tscn` `Scene File`s and selective
 * script-backed `.tres` `Custom Resource` files (ADR-0003).
 *
 * Emits at most one `file` node (zero `component` nodes) and cross-file
 * `UnresolvedReference`s for attached `.gd` scripts and instanced `.tscn` sub-scenes.
 */
export class GodotSceneExtractor {
  private readonly filePath: string;
  private readonly source: string;
  private readonly fileExtension: string;

  constructor(filePath: string, source: string, fileExtension?: string) {
    this.filePath = filePath;
    this.source = source;
    const dot = filePath.lastIndexOf('.');
    this.fileExtension = (fileExtension ?? (dot >= 0 ? filePath.slice(dot) : '')).toLowerCase();
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    const nodes: Node[] = [];
    const unresolvedReferences: UnresolvedReference[] = [];
    const errors: ExtractionError[] = [];

    try {
      if (this.fileExtension === '.tres') {
        this.extractTres(nodes, unresolvedReferences);
      } else {
        this.extractTscn(nodes, unresolvedReferences);
      }
    } catch (error) {
      errors.push({
        message: `Godot scene/resource extraction error: ${error instanceof Error ? error.message : String(error)}`,
        filePath: this.filePath,
        severity: 'error',
        code: 'parse_error',
      });
    }

    return {
      nodes,
      edges: [],
      unresolvedReferences,
      errors,
      durationMs: Date.now() - startTime,
    };
  }

  private createFileNode(lines: string[]): Node {
    const normalized = this.filePath.replace(/\\/g, '/');
    const name = normalized.split('/').pop() || normalized;
    const id = generateNodeId(this.filePath, 'file', this.filePath, 1);
    return {
      id,
      kind: 'file',
      name,
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'gdscript',
      startLine: 1,
      endLine: lines.length,
      startColumn: 0,
      endColumn: lines[lines.length - 1]?.length || 0,
      updatedAt: Date.now(),
    };
  }

  private pushUniqueRef(
    refs: UnresolvedReference[],
    seen: Set<string>,
    fromNodeId: string,
    referenceName: string,
    referenceKind: ReferenceKind,
    line: number,
    column: number
  ): void {
    const key = `${referenceKind}:${referenceName}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({
      fromNodeId,
      referenceName,
      referenceKind,
      line,
      column,
      filePath: this.filePath,
      language: 'gdscript',
    });
  }

  private extractTscn(nodes: Node[], refs: UnresolvedReference[]): void {
    const lines = this.source.split(/\r?\n/);
    const fileNode = this.createFileNode(lines);
    nodes.push(fileNode);

    const parsed = parseTscnContent(this.source);
    const seenRefs = new Set<string>();

    for (const nodeInfo of parsed.nodes.values()) {
      if (nodeInfo.instanceRef) {
        const entry = nodeInfo.instanceRef;
        if (entry.type === 'PackedScene' || entry.path?.toLowerCase().endsWith('.tscn') || entry.uid) {
          const target = resolveExtResourceTarget(entry);
          if (target) {
            this.pushUniqueRef(
              refs,
              seenRefs,
              fileNode.id,
              target,
              'instantiates',
              nodeInfo.instanceLine ?? 1,
              nodeInfo.instanceCol ?? 0
            );
          }
        }
      }

      if (nodeInfo.scriptRef) {
        const entry = nodeInfo.scriptRef;
        if (isGdScriptExtResource(entry)) {
          const target = resolveExtResourceTarget(entry);
          if (target) {
            this.pushUniqueRef(
              refs,
              seenRefs,
              fileNode.id,
              target,
              'references',
              nodeInfo.scriptLine ?? 1,
              nodeInfo.scriptCol ?? 0
            );
          }
        }
      }
    }
  }

  private extractTres(nodes: Node[], refs: UnresolvedReference[]): void {
    if (!isCustomResourceTres(this.source)) {
      return;
    }

    const lines = this.source.split(/\r?\n/);
    const fileNode = this.createFileNode(lines);
    nodes.push(fileNode);

    const extResources = new Map<string, ExtResourceEntry>();
    const seenRefs = new Set<string>();
    let scriptClassName: string | undefined;
    let scriptClassLine = 1;
    let inResourceSection = false;
    let emittedScriptRef = false;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]!;
      const line = rawLine.trim();
      if (!line || line.startsWith(';')) continue;
      const lineNum = i + 1;

      if (line.startsWith('[')) {
        if (line.startsWith('[gd_resource ')) {
          const clsMatch = line.match(GD_RESOURCE_SCRIPT_CLASS_RE);
          if (clsMatch?.[1]) {
            scriptClassName = clsMatch[1];
            scriptClassLine = lineNum;
          }
          inResourceSection = false;
          continue;
        }

        if (line.startsWith('[ext_resource ')) {
          const parsed = parseExtResource(line);
          if (parsed) extResources.set(parsed.id, parsed.entry);
          inResourceSection = false;
          continue;
        }

        inResourceSection = line === '[resource]';
        continue;
      }

      if (!inResourceSection) continue;

      const scriptMatch = line.match(SCRIPT_ASSIGN_RE);
      const scriptExtId = scriptMatch?.[1] ?? scriptMatch?.[2];
      if (scriptExtId) {
        const entry = extResources.get(scriptExtId);
        if (entry && isGdScriptExtResource(entry)) {
          const target = resolveExtResourceTarget(entry);
          if (target) {
            const col = Math.max(0, rawLine.indexOf('ExtResource'));
            this.pushUniqueRef(refs, seenRefs, fileNode.id, target, 'instantiates', lineNum, col);
            emittedScriptRef = true;
          }
        }
      }
    }

    if (!emittedScriptRef && scriptClassName) {
      this.pushUniqueRef(refs, seenRefs, fileNode.id, scriptClassName, 'references', scriptClassLine, 0);
    }
  }
}
