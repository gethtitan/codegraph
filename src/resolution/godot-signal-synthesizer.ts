/**
 * GDScript (Godot 4 & legacy) dynamic Signal dispatch synthesizer.
 *
 * Synthesizes:
 * - Heuristic `calls` edges (`emitterFn -> handlerFn`) for custom project `Signal`s
 *   supporting Godot 4 (`sig.emit(...)`, `obj.sig.connect(handler)`) and legacy
 *   (`emit_signal("sig", ...)`, `connect("sig", ...)`).
 * - Dual-track `references` edges (`emitterFn / connectorFn -> Signal`) to declared
 *   project `Signal` nodes.
 * - `connectorFn --references--> handlerFn` for engine built-in signal connections
 *   (e.g. `$Button.pressed.connect(_on_click)`) without creating virtual signal nodes.
 */
import type { Edge, Node } from '../types';
import type { MaybeYield } from './cooperative-yield';
import { collectResolvedSceneConnections, getAutoloadMap } from './frameworks/godot';
import {
  findGdscriptProjectRoot,
  findTopLevelGdscriptClass,
  resolveGdscriptFileSupertype,
  resolveGdscriptMethodInHierarchy,
} from './gdscript';
import { enclosingFn, linesOf, makeLineAt } from './synth-utils';
import type { ResolutionContext } from './types';

const SIGNAL_FANOUT_CAP = 6;
const MAX_INHERITANCE_DEPTH = 16;

const NOT_A_HANDLER_NAME: ReadonlySet<string> = new Set([
  'func', 'true', 'false', 'null', 'self', 'super', 'Callable',
]);

/** Godot 4: `sig.emit(...)` / `obj.sig.emit(...)`. */
const GD4_EMIT_RE = /([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.emit\s*\(/g;
/** Legacy: `emit_signal("sig", ...)` / `obj.emit_signal("sig", ...)`. */
const LEGACY_EMIT_RE = /(?:([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.)?\bemit_signal\s*\(\s*['"]([A-Za-z_]\w*)['"]/g;
/**
 * Godot 4: `sig.connect(handler)` / `obj.sig.connect(self.handler)` / `obj.sig.connect(Callable(target, "fn"))`.
 * Groups: 1=chain, 2=Callable target, 3=Callable method, 4=handler target, 5=handler name.
 */
const GD4_CONNECT_RE =
  /([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.connect\s*\(\s*(?:Callable\s*\(\s*(?:([A-Za-z_]\w*)\s*,\s*)?['"]([A-Za-z_]\w*)['"]\s*\)|(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*))/g;
/**
 * Legacy: `connect("sig", handler)` / `obj.connect("sig", target, "fn")` / `connect("sig", Callable(target, "fn"))`.
 * Groups: 1=receiver, 2=sig, 3=Callable target, 4=Callable fn, 5=3-arg target, 6=3-arg fn, 7=handler target, 8=handler name.
 */
const LEGACY_CONNECT_RE =
  /(?:([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.)?\bconnect\s*\(\s*['"]([A-Za-z_]\w*)['"]\s*,\s*(?:Callable\s*\(\s*(?:([A-Za-z_]\w*)\s*,\s*)?['"]([A-Za-z_]\w*)['"]\s*\)|([A-Za-z_]\w*)\s*,\s*['"]([A-Za-z_]\w*)['"]|(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*))/g;

interface ReceiverIdentity {
  primaryFile: string;
  primaryKey: string;
  /** File paths and Script Class IDs in this receiver's `extends` chain (inclusive). */
  ancestors: Set<string>;
}

interface EmitSite {
  kind: 'emit';
  file: string;
  line: number;
  signalName: string;
  fn: Node;
  receiver: ReceiverIdentity | null;
  resolvedSignal: Node | null;
}

interface ConnectSite {
  kind: 'connect';
  file: string;
  line: number;
  signalName: string;
  fn: Node;
  handler: Node;
  receiver: ReceiverIdentity | null;
  resolvedSignal: Node | null;
}

interface SignalIndex {
  byName: Map<string, Node[]>;
  byFile: Map<string, Map<string, Node>>;
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function distinct<T>(items: readonly T[], key: (item: T) => string): number {
  return new Set(items.map(key)).size;
}

function firstOfEach<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** True when `idx` sits inside a `#` line comment (outside string literals) on its line. */
function isInLineComment(content: string, idx: number): boolean {
  const lineStart = content.lastIndexOf('\n', idx - 1) + 1;
  let quote: string | null = null;
  for (let i = lineStart; i < idx; i++) {
    const ch = content[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return true;
    }
  }
  return false;
}

/**
 * True when the character immediately preceding a matched chain indicates a
 * node-path (`$`, `%`, `/`), string literal, call/index result, or longer dot chain
 * whose leading identifier is not a standalone receiver variable/class.
 */
function isBrokenReceiverPrefix(ch: string): boolean {
  return ch === '$' || ch === '%' || ch === '/' || ch === '"' || ch === "'" || ch === ')' || ch === ']' || ch === '.';
}

/**
 * Split a dotted chain like `EventBus.score_changed` or `sig` into receiver expression and signal name.
 * Returns `receiverExpr = null` when preceded by `$`, `%`, `/`, quotes, `)`, or `]` (e.g. `$Player/Hitbox.died`).
 */
function splitReceiverAndSignal(
  content: string,
  matchIndex: number,
  chain: string,
): { receiverExpr: string | null; signalName: string } {
  const prev = matchIndex > 0 ? content[matchIndex - 1]! : '';
  const brokenPrefix = isBrokenReceiverPrefix(prev);
  const dotIdx = chain.lastIndexOf('.');
  if (dotIdx < 0) {
    return { receiverExpr: brokenPrefix ? null : 'self', signalName: chain };
  }
  return {
    receiverExpr: brokenPrefix ? null : chain.slice(0, dotIdx),
    signalName: chain.slice(dotIdx + 1),
  };
}

/** Static regexes scanned once per enclosing function to cache local/param type annotations. */
const TYPED_DECL_RE = /\b([A-Za-z_]\w*)\s*:\s*([A-Z]\w*)/g;
const INFERRED_NEW_RE = /\bvar\s+([A-Za-z_]\w*)\s*:=\s*([A-Z]\w*)\.new\b/g;

function extractTypeFromSignature(signature: string | undefined): string | null {
  if (!signature) return null;
  const m = /^:\s*([A-Z]\w*)|^([A-Z]\w*)\.new\b/.exec(signature.trim());
  return m?.[1] ?? m?.[2] ?? null;
}

function collectFunctionLocalTypes(content: string, fn: Node): Map<string, string> {
  const map = new Map<string, string>();
  const lines = linesOf(content);
  const start = Math.max(0, fn.startLine - 1);
  const end = Math.min(lines.length, fn.endLine ?? fn.startLine);
  for (let i = start; i < end; i++) {
    const line = lines[i]!;
    TYPED_DECL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TYPED_DECL_RE.exec(line))) {
      if (!map.has(m[1]!)) map.set(m[1]!, m[2]!);
    }
    INFERRED_NEW_RE.lastIndex = 0;
    while ((m = INFERRED_NEW_RE.exec(line))) {
      if (!map.has(m[1]!)) map.set(m[1]!, m[2]!);
    }
  }
  return map;
}

function collectProjectSignals(ctx: ResolutionContext): SignalIndex {
  const byName = new Map<string, Node[]>();
  const byFile = new Map<string, Map<string, Node>>();
  const iter = ctx.iterateNodesByKind ? ctx.iterateNodesByKind('property') : ctx.getNodesByKind('property');
  for (const n of iter) {
    if (n.language !== 'gdscript' || !n.signature || !/^signal\b/.test(n.signature)) continue;
    push(byName, n.name, n);
    let fileMap = byFile.get(n.filePath);
    if (!fileMap) {
      fileMap = new Map();
      byFile.set(n.filePath, fileMap);
    }
    if (!fileMap.has(n.name)) fileMap.set(n.name, n);
  }
  return { byName, byFile };
}

class SignalResolverEnv {
  private readonly identities = new Map<string, ReceiverIdentity>();
  private readonly classFiles = new Map<string, string | null>();
  private readonly fileMemberNodes = new Map<string, Map<string, Node>>();
  private readonly fnLocalTypes = new Map<string, Map<string, string>>();

  constructor(
    private readonly ctx: ResolutionContext,
    private readonly signals: SignalIndex,
  ) {}

  identityForFile(filePath: string): ReceiverIdentity {
    const cached = this.identities.get(filePath);
    if (cached) return cached;

    const topClass = findTopLevelGdscriptClass(filePath, this.ctx);
    const primaryKey = topClass ? `class:${topClass.id}` : `file:${filePath}`;
    const ancestors = new Set<string>([`file:${filePath}`]);
    if (topClass) ancestors.add(`class:${topClass.id}`);

    const visited = new Set<string>([filePath]);
    let cur: string | null = filePath;
    for (let depth = 0; cur && depth < MAX_INHERITANCE_DEPTH; depth++) {
      const sup = resolveGdscriptFileSupertype(cur, this.ctx);
      if (!sup) break;
      ancestors.add(`file:${sup.filePath}`);
      if (sup.kind === 'class') ancestors.add(`class:${sup.id}`);
      if (visited.has(sup.filePath)) break;
      visited.add(sup.filePath);
      cur = sup.filePath;
    }

    const identity: ReceiverIdentity = { primaryFile: filePath, primaryKey, ancestors };
    this.identities.set(filePath, identity);
    return identity;
  }

  private resolveTypeNameToFile(typeName: string, fromFile: string): string | null {
    const projectRoot = findGdscriptProjectRoot(fromFile, this.ctx);
    if (projectRoot !== null) {
      const autoloadFile = getAutoloadMap(projectRoot, this.ctx).get(typeName);
      if (autoloadFile) return autoloadFile;
    }
    if (this.classFiles.has(typeName)) return this.classFiles.get(typeName)!;
    const cls = this.ctx
      .getNodesByName(typeName)
      .find((n) => n.language === 'gdscript' && n.kind === 'class' && n.isExported);
    const resolved = cls?.filePath ?? null;
    this.classFiles.set(typeName, resolved);
    return resolved;
  }

  resolveReceiver(
    file: string,
    nodesInFile: readonly Node[],
    content: string,
    fn: Node | null,
    receiverExpr: string | null,
  ): ReceiverIdentity | null {
    if (receiverExpr === null) return null;
    if (receiverExpr === 'self') return this.identityForFile(file);

    // Strip a single leading `self.` (e.g. `self.enemy` -> `enemy`), but do not
    // collapse multi-segment chains like `Autoload.child` onto their first segment.
    const normalized = receiverExpr.startsWith('self.') ? receiverExpr.slice(5) : receiverExpr;
    if (!normalized || normalized.includes('.')) return null;

    const directFile = this.resolveTypeNameToFile(normalized, file);
    if (directFile) return this.identityForFile(directFile);

    const memberNode = this.getMemberNode(file, nodesInFile, normalized);
    const memberType =
      extractTypeFromSignature(memberNode?.signature) ?? this.getLocalOrParamType(content, fn, normalized);
    if (!memberType) return null;

    const typedFile = this.resolveTypeNameToFile(memberType, file);
    return typedFile ? this.identityForFile(typedFile) : null;
  }

  private getLocalOrParamType(content: string, fn: Node | null, varName: string): string | null {
    if (!fn) return null;
    let map = this.fnLocalTypes.get(fn.id);
    if (!map) {
      map = collectFunctionLocalTypes(content, fn);
      this.fnLocalTypes.set(fn.id, map);
    }
    return map.get(varName) ?? null;
  }

  private getMemberNode(file: string, nodesInFile: readonly Node[], name: string): Node | undefined {
    let byName = this.fileMemberNodes.get(file);
    if (!byName) {
      byName = new Map();
      for (const n of nodesInFile) {
        if ((n.kind === 'variable' || n.kind === 'constant') && !byName.has(n.name)) {
          byName.set(n.name, n);
        }
      }
      this.fileMemberNodes.set(file, byName);
    }
    return byName.get(name);
  }

  resolveHandler(
    file: string,
    nodesInFile: readonly Node[],
    content: string,
    fn: Node | null,
    targetExpr: string | undefined,
    handlerName: string,
  ): Node | null {
    if (NOT_A_HANDLER_NAME.has(handlerName)) return null;
    let targetFile: string | null = file;
    if (targetExpr && targetExpr !== 'self') {
      targetFile = this.resolveReceiver(file, nodesInFile, content, fn, targetExpr)?.primaryFile ?? null;
    }
    if (!targetFile) return null;
    return resolveGdscriptMethodInHierarchy(targetFile, handlerName, this.ctx);
  }

  resolveSignalNode(signalName: string, receiver: ReceiverIdentity | null): Node | null {
    const candidates = this.signals.byName.get(signalName);
    if (!candidates || candidates.length === 0) return null;

    if (receiver) {
      const visited = new Set<string>();
      let cur: string | null = receiver.primaryFile;
      for (let depth = 0; cur && depth < MAX_INHERITANCE_DEPTH; depth++) {
        const sig = this.signals.byFile.get(cur)?.get(signalName);
        if (sig) return sig;
        if (visited.has(cur)) break;
        visited.add(cur);
        cur = resolveGdscriptFileSupertype(cur, this.ctx)?.filePath ?? null;
      }
      return null;
    }

    return candidates.length === 1 ? candidates[0]! : null;
  }
}

function sameReceiverHierarchy(a: ReceiverIdentity, b: ReceiverIdentity): boolean {
  return a.ancestors.has(b.primaryKey) || b.ancestors.has(a.primaryKey);
}

/** Synthesize GDScript `Signal` dispatch `calls` and `references` edges across `.gd` files. */
export async function godotSignalEdges(
  ctx: ResolutionContext,
  onYield: MaybeYield,
): Promise<Edge[]> {
  const signals = collectProjectSignals(ctx);
  const env = new SignalResolverEnv(ctx, signals);

  const emitsBySignal = new Map<string, EmitSite[]>();
  const connectsBySignal = new Map<string, ConnectSite[]>();
  const edges: Edge[] = [];
  const seenRefs = new Set<string>();

  const pushRef = (source: string, target: string, line: number, signalName: string, registeredAt?: string): void => {
    const key = `${source}>${target}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    edges.push({
      source,
      target,
      kind: 'references',
      line,
      provenance: 'heuristic',
      metadata: registeredAt
        ? { synthesizedBy: 'godot-signal', signal: signalName, registeredAt }
        : { synthesizedBy: 'godot-signal', signal: signalName },
    });
  };

  let scanned = 0;
  for (const file of ctx.getAllFiles()) {
    if (!file.toLowerCase().endsWith('.gd')) continue;
    if ((++scanned & 15) === 0) await onYield();

    const content = ctx.readFile(file);
    if (!content) continue;

    const hasGd4Emit = content.includes('.emit(');
    const hasLegacyEmit = content.includes('emit_signal(');
    const hasConnect = content.includes('.connect(') || content.includes('connect(');
    if (!hasGd4Emit && !hasLegacyEmit && !hasConnect) continue;

    const lineAt = makeLineAt(content, 1);
    const nodesInFile = ctx.getNodesInFile(file);

    const recordEmit = (matchIndex: number, receiverExpr: string | null, signalName: string): void => {
      const line = lineAt(matchIndex);
      const fn = enclosingFn(nodesInFile, line);
      if (!fn) return;
      const receiver = env.resolveReceiver(file, nodesInFile, content, fn, receiverExpr);
      const resolvedSignal = env.resolveSignalNode(signalName, receiver);
      if (resolvedSignal) pushRef(fn.id, resolvedSignal.id, line, signalName);
      push(emitsBySignal, signalName, { kind: 'emit', file, line, signalName, fn, receiver, resolvedSignal });
    };

    const recordConnect = (
      matchIndex: number,
      receiverExpr: string | null,
      signalName: string,
      targetExpr: string | undefined,
      handlerName: string,
    ): void => {
      const line = lineAt(matchIndex);
      const fn = enclosingFn(nodesInFile, line);
      if (!fn) return;
      const handler = env.resolveHandler(file, nodesInFile, content, fn, targetExpr, handlerName);
      if (!handler) return;

      const receiver = env.resolveReceiver(file, nodesInFile, content, fn, receiverExpr);
      const resolvedSignal = env.resolveSignalNode(signalName, receiver);
      const hasProjectSignal = signals.byName.has(signalName);

      if (resolvedSignal) {
        pushRef(fn.id, resolvedSignal.id, line, signalName);
      } else if (!hasProjectSignal) {
        // Engine built-in signal connection: link registering function -> handler without virtual signal nodes.
        pushRef(fn.id, handler.id, line, signalName, `${file}:${line}`);
        return;
      }

      push(connectsBySignal, signalName, {
        kind: 'connect',
        file,
        line,
        signalName,
        fn,
        handler,
        receiver,
        resolvedSignal,
      });
    };

    if (hasGd4Emit) {
      GD4_EMIT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = GD4_EMIT_RE.exec(content))) {
        if (isInLineComment(content, m.index)) continue;
        const { receiverExpr, signalName } = splitReceiverAndSignal(content, m.index, m[1]!);
        recordEmit(m.index, receiverExpr, signalName);
      }
    }

    if (hasLegacyEmit) {
      LEGACY_EMIT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LEGACY_EMIT_RE.exec(content))) {
        if (isInLineComment(content, m.index)) continue;
        const prev = m.index > 0 ? content[m.index - 1]! : '';
        const broken = isBrokenReceiverPrefix(prev);
        const receiverExpr = m[1] ? (broken ? null : m[1]) : (broken ? null : 'self');
        recordEmit(m.index, receiverExpr, m[2]!);
      }
    }

    if (hasConnect) {
      GD4_CONNECT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = GD4_CONNECT_RE.exec(content))) {
        if (isInLineComment(content, m.index)) continue;
        const { receiverExpr, signalName } = splitReceiverAndSignal(content, m.index, m[1]!);
        const targetExpr = m[2] ?? m[4];
        const handlerName = (m[3] ?? m[5])!;
        recordConnect(m.index, receiverExpr, signalName, targetExpr, handlerName);
      }

      LEGACY_CONNECT_RE.lastIndex = 0;
      while ((m = LEGACY_CONNECT_RE.exec(content))) {
        if (isInLineComment(content, m.index)) continue;
        const prev = m.index > 0 ? content[m.index - 1]! : '';
        const broken = isBrokenReceiverPrefix(prev);
        const receiverExpr = m[1] ? (broken ? null : m[1]) : (broken ? null : 'self');
        const signalName = m[2]!;
        const targetExpr = m[3] ?? m[5] ?? m[7];
        const handlerName = (m[4] ?? m[6] ?? m[8])!;
        recordConnect(m.index, receiverExpr, signalName, targetExpr, handlerName);
      }
    }
  }

  // Bridge Scene Connection ([connection]) entries whose `from` node (or instanced
  // sub-scene root) declares a custom `Signal` into the Signal synthesizer.
  const sceneConnections = await collectResolvedSceneConnections(ctx, onYield);
  for (const conn of sceneConnections) {
    if (!conn.signal || !conn.fromScript) continue;
    const fromReceiver = env.identityForFile(conn.fromScript);
    const resolvedSignal = env.resolveSignalNode(conn.signal, fromReceiver);
    if (!resolvedSignal) continue;
    push(connectsBySignal, conn.signal, {
      kind: 'connect',
      file: conn.scenePath,
      line: conn.line,
      signalName: conn.signal,
      fn: conn.handlerNode,
      handler: conn.handlerNode,
      receiver: fromReceiver,
      resolvedSignal,
    });
  }

  const seenCalls = new Set<string>();
  let paired = 0;
  for (const [signalName, emits] of emitsBySignal) {
    const connects = connectsBySignal.get(signalName);
    if (!connects || connects.length === 0) continue;

    if (
      distinct(emits, (e) => e.fn.id) > SIGNAL_FANOUT_CAP ||
      distinct(connects, (c) => c.handler.id) > SIGNAL_FANOUT_CAP
    ) {
      continue;
    }

    const candidates = signals.byName.get(signalName);
    const uniqueSignal = candidates && candidates.length === 1 ? candidates[0]! : null;

    const repEmits = firstOfEach(
      emits,
      (e) => `${e.fn.id}\n${e.file}\n${e.receiver?.primaryKey ?? ''}\n${e.resolvedSignal?.id ?? ''}`,
    );
    const repConnects = firstOfEach(
      connects,
      (c) => `${c.handler.id}\n${c.file}\n${c.receiver?.primaryKey ?? ''}\n${c.resolvedSignal?.id ?? ''}`,
    );

    for (const e of repEmits) {
      for (const c of repConnects) {
        if ((++paired & 255) === 0) await onYield();
        if (e.fn.id === c.handler.id) continue;

        let match = false;
        if (e.receiver && c.receiver) {
          match =
            sameReceiverHierarchy(e.receiver, c.receiver) &&
            e.resolvedSignal !== null &&
            e.resolvedSignal.id === c.resolvedSignal?.id;
        } else if (uniqueSignal) {
          const eOk = !e.receiver || e.resolvedSignal?.id === uniqueSignal.id;
          const cOk = !c.receiver || c.resolvedSignal?.id === uniqueSignal.id;
          match = eOk && cOk;
        }

        if (!match) continue;
        const key = `${e.fn.id}>${c.handler.id}`;
        if (seenCalls.has(key)) continue;
        seenCalls.add(key);

        edges.push({
          source: e.fn.id,
          target: c.handler.id,
          kind: 'calls',
          line: e.line,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'godot-signal',
            signal: signalName,
            registeredAt: `${c.file}:${c.line}`,
          },
        });
      }
    }
  }

  return edges;
}
