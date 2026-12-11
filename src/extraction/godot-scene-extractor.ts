import { ExtractionError, ExtractionResult, Node, ReferenceKind, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';

interface ExtResourceEntry {
  type: string;
  path?: string;
  uid?: string;
}

const EXT_RESOURCE_TYPE_RE = /\btype\s*=\s*"([^"]+)"/;
const EXT_RESOURCE_PATH_RE = /\bpath\s*=\s*"([^"]+)"/;
const EXT_RESOURCE_UID_RE = /\buid\s*=\s*"([^"]+)"/;
const EXT_RESOURCE_ID_RE = /\bid\s*=\s*(?:"([^"]+)"|(\d+))/;
const GD_RESOURCE_SCRIPT_CLASS_RE = /\bscript_class\s*=\s*"([^"]+)"/;
const NODE_INSTANCE_RE = /\binstance\s*=\s*ExtResource\(\s*(?:"([^"]+)"|(\d+))\s*\)/;
const SCRIPT_ASSIGN_RE = /^\s*script\s*=\s*ExtResource\(\s*(?:"([^"]+)"|(\d+))\s*\)/;

/**
 * Return true if a `.tres` file is a script-backed `Custom Resource` rather than
 * a pure engine asset (`Theme`, `TileSet`, `Animation`, `StyleBoxFlat`, etc.).
 * Runs in a single linear pass over the file's lines.
 */
export function isCustomResourceTres(source: string): boolean {
  let hasScriptClass = false;
  let hasScriptExtResource = false;
  let hasScriptAssignment = false;

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith(';')) continue;

    if (line.startsWith('[gd_resource ')) {
      const clsMatch = line.match(GD_RESOURCE_SCRIPT_CLASS_RE);
      if (clsMatch?.[1]) {
        hasScriptClass = true;
      }
      continue;
    }

    if (line.startsWith('[ext_resource ')) {
      const typeMatch = line.match(EXT_RESOURCE_TYPE_RE);
      if (typeMatch?.[1] === 'Script') {
        hasScriptExtResource = true;
      }
      continue;
    }

    if (SCRIPT_ASSIGN_RE.test(line)) {
      hasScriptAssignment = true;
      if (hasScriptExtResource) return true;
    }
  }

  return hasScriptClass || (hasScriptExtResource && hasScriptAssignment);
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

  private parseExtResourceLine(line: string, extResources: Map<string, ExtResourceEntry>): void {
    const idMatch = line.match(EXT_RESOURCE_ID_RE);
    const id = idMatch?.[1] ?? idMatch?.[2];
    if (!id) return;
    const typeMatch = line.match(EXT_RESOURCE_TYPE_RE);
    const pathMatch = line.match(EXT_RESOURCE_PATH_RE);
    const uidMatch = line.match(EXT_RESOURCE_UID_RE);
    extResources.set(id, {
      type: typeMatch?.[1] ?? '',
      path: pathMatch?.[1],
      uid: uidMatch?.[1],
    });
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

    const extResources = new Map<string, ExtResourceEntry>();
    const seenRefs = new Set<string>();
    let inNodeSection = false;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]!;
      const line = rawLine.trim();
      if (!line || line.startsWith(';')) continue;
      const lineNum = i + 1;

      if (line.startsWith('[')) {
        if (line.startsWith('[ext_resource ')) {
          this.parseExtResourceLine(line, extResources);
          inNodeSection = false;
          continue;
        }

        if (line.startsWith('[node ')) {
          inNodeSection = true;
          const instMatch = line.match(NODE_INSTANCE_RE);
          const extId = instMatch?.[1] ?? instMatch?.[2];
          if (extId) {
            const entry = extResources.get(extId);
            if (entry && (entry.type === 'PackedScene' || entry.path?.toLowerCase().endsWith('.tscn') || entry.uid)) {
              const target = resolveExtResourceTarget(entry);
              if (target) {
                const col = Math.max(0, rawLine.indexOf('ExtResource'));
                this.pushUniqueRef(refs, seenRefs, fileNode.id, target, 'instantiates', lineNum, col);
              }
            }
          }
          continue;
        }

        inNodeSection = false;
        continue;
      }

      if (!inNodeSection) continue;

      const scriptMatch = line.match(SCRIPT_ASSIGN_RE);
      const scriptExtId = scriptMatch?.[1] ?? scriptMatch?.[2];
      if (scriptExtId) {
        const entry = extResources.get(scriptExtId);
        if (entry && (entry.type === 'Script' || entry.path?.toLowerCase().endsWith('.gd') || entry.uid)) {
          const target = resolveExtResourceTarget(entry);
          if (target) {
            const col = Math.max(0, rawLine.indexOf('ExtResource'));
            this.pushUniqueRef(refs, seenRefs, fileNode.id, target, 'references', lineNum, col);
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
          this.parseExtResourceLine(line, extResources);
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
        if (entry && (entry.type === 'Script' || entry.path?.toLowerCase().endsWith('.gd') || entry.uid)) {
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
