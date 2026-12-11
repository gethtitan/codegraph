/**
 * GDScript v2 Signal dynamic dispatch synthesis end-to-end tests.
 *
 * Exercises the public CodeGraph indexing + query seam on temporary Godot
 * project directories.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';

let tmpDir: string | undefined;
let cg: CodeGraph | undefined;

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

function createProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gd-signals-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

describe('GDScript v2 Signal dynamic dispatch synthesis', () => {
  it('synthesizes heuristic calls and signal references across a shared Autoload Singleton', async () => {
    tmpDir = createProject({
      'project.godot': [
        '[application]',
        'config/name="SignalTest"',
        '',
        '[autoload]',
        'EventBus="*res://autoload/event_bus.gd"',
      ].join('\n'),
      'autoload/event_bus.gd': [
        'extends Node',
        '',
        'signal player_died(score: int)',
        '',
        'func broadcast_death(score: int) -> void:',
        '\tplayer_died.emit(score)',
      ].join('\n'),
      'scripts/player.gd': [
        'extends Node',
        '',
        'func take_fatal_hit() -> void:',
        '\tEventBus.player_died.emit(42)',
      ].join('\n'),
      'scripts/hud.gd': [
        'extends Control',
        '',
        'func _ready() -> void:',
        '\tEventBus.player_died.connect(_on_player_died)',
        '',
        'func _on_player_died(score: int) -> void:',
        '\tpass',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const broadcastDeath = cg.getNodesByKind('function').find((n) => n.name === 'broadcast_death');
    const takeFatalHit = cg.getNodesByKind('function').find((n) => n.name === 'take_fatal_hit');
    const readyFn = cg.getNodesByKind('function').find((n) => n.name === '_ready');
    const onPlayerDied = cg.getNodesByKind('function').find((n) => n.name === '_on_player_died');
    const sigDecl = cg.getNodesByKind('property').find((n) => n.name === 'player_died');

    expect(broadcastDeath).toBeDefined();
    expect(takeFatalHit).toBeDefined();
    expect(readyFn).toBeDefined();
    expect(onPlayerDied).toBeDefined();
    expect(sigDecl).toBeDefined();

    // Heuristic calls edges from both emitters to handler
    const incomingCalls = cg.getIncomingEdges(onPlayerDied!.id).filter((e) => e.kind === 'calls');
    const callerIds = new Set(incomingCalls.map((e) => e.source));
    expect(callerIds.has(broadcastDeath!.id)).toBe(true);
    expect(callerIds.has(takeFatalHit!.id)).toBe(true);
    for (const e of incomingCalls) {
      if (e.source === broadcastDeath!.id || e.source === takeFatalHit!.id) {
        expect(e.provenance).toBe('heuristic');
      }
    }

    // Dual-track references edges to the Signal declaration
    const sigRefs = cg.getIncomingEdges(sigDecl!.id).filter((e) => e.kind === 'references');
    const sigRefSources = new Set(sigRefs.map((e) => e.source));
    expect(sigRefSources.has(broadcastDeath!.id)).toBe(true);
    expect(sigRefSources.has(takeFatalHit!.id)).toBe(true);
    expect(sigRefSources.has(readyFn!.id)).toBe(true);
  });

  it('pairs signals across Script Class extends hierarchy and legacy emit_signal/connect while rejecting out-of-scope decoy handlers', async () => {
    tmpDir = createProject({
      'project.godot': '[application]\nconfig/name="HierarchySignalTest"\n',
      'scripts/base_entity.gd': [
        'class_name BaseEntity',
        'extends Node',
        '',
        'signal died',
      ].join('\n'),
      'scripts/enemy.gd': [
        'class_name Enemy',
        'extends BaseEntity',
        '',
        'signal legacy_ping',
        '',
        'func die() -> void:',
        '\tdied.emit()',
        '',
        'func ping_legacy() -> void:',
        '\temit_signal("legacy_ping")',
        '',
        'func setup() -> void:',
        '\tconnect("legacy_ping", Callable(self, "_on_legacy_ping"))',
        '',
        'func _on_legacy_ping() -> void:',
        '\tpass',
      ].join('\n'),
      'scripts/main.gd': [
        'extends Node',
        '',
        'var enemy: Enemy',
        '',
        'func _ready() -> void:',
        '\tenemy.died.connect(_on_enemy_died)',
        '',
        'func _on_enemy_died() -> void:',
        '\tpass',
      ].join('\n'),
      'scripts/decoy.gd': [
        'class_name Decoy',
        'extends Node',
        '',
        'func _on_enemy_died() -> void:',
        '\tpass',
        '',
        'func _on_legacy_ping() -> void:',
        '\tpass',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const dieFn = cg.getNodesByKind('method').find((n) => n.name === 'die');
    const pingLegacyFn = cg.getNodesByKind('method').find((n) => n.name === 'ping_legacy');
    const setupFn = cg.getNodesByKind('method').find((n) => n.name === 'setup');
    const readyFn = cg.getNodesByKind('function').find((n) => n.name === '_ready');

    const mainHandler = cg
      .getNodesByKind('function')
      .find((n) => n.name === '_on_enemy_died' && n.filePath.endsWith('main.gd'));
    const decoyEnemyHandler = cg
      .getNodesByKind('method')
      .find((n) => n.name === '_on_enemy_died' && n.filePath.endsWith('decoy.gd'));
    const enemyLegacyHandler = cg
      .getNodesByKind('method')
      .find((n) => n.name === '_on_legacy_ping' && n.filePath.endsWith('enemy.gd'));
    const decoyLegacyHandler = cg
      .getNodesByKind('method')
      .find((n) => n.name === '_on_legacy_ping' && n.filePath.endsWith('decoy.gd'));

    const diedSig = cg.getNodesByKind('property').find((n) => n.name === 'died');
    const legacySig = cg.getNodesByKind('property').find((n) => n.name === 'legacy_ping');

    expect(dieFn).toBeDefined();
    expect(pingLegacyFn).toBeDefined();
    expect(setupFn).toBeDefined();
    expect(readyFn).toBeDefined();
    expect(mainHandler).toBeDefined();
    expect(decoyEnemyHandler).toBeDefined();
    expect(enemyLegacyHandler).toBeDefined();
    expect(decoyLegacyHandler).toBeDefined();
    expect(diedSig).toBeDefined();
    expect(legacySig).toBeDefined();

    // Inherited signal: Enemy.die() -> Main._on_enemy_died
    const mainCallers = new Set(
      cg.getIncomingEdges(mainHandler!.id).filter((e) => e.kind === 'calls').map((e) => e.source),
    );
    expect(mainCallers.has(dieFn!.id)).toBe(true);

    // Legacy signal: Enemy.ping_legacy() -> Enemy._on_legacy_ping
    const legacyCallers = new Set(
      cg.getIncomingEdges(enemyLegacyHandler!.id).filter((e) => e.kind === 'calls').map((e) => e.source),
    );
    expect(legacyCallers.has(pingLegacyFn!.id)).toBe(true);

    // Decoys must NOT be linked
    expect(cg.getIncomingEdges(decoyEnemyHandler!.id).filter((e) => e.kind === 'calls')).toEqual([]);
    expect(cg.getIncomingEdges(decoyLegacyHandler!.id).filter((e) => e.kind === 'calls')).toEqual([]);

    // Signal reference tracking for both Godot 4 and legacy
    const diedRefs = new Set(
      cg.getIncomingEdges(diedSig!.id).filter((e) => e.kind === 'references').map((e) => e.source),
    );
    expect(diedRefs.has(dieFn!.id)).toBe(true);
    expect(diedRefs.has(readyFn!.id)).toBe(true);

    const legacyRefs = new Set(
      cg.getIncomingEdges(legacySig!.id).filter((e) => e.kind === 'references').map((e) => e.source),
    );
    expect(legacyRefs.has(pingLegacyFn!.id)).toBe(true);
    expect(legacyRefs.has(setupFn!.id)).toBe(true);
  });

  it('pairs untyped receivers only for project-wide unique signals within fanout cap, rejecting ambiguous and over-cap signals', async () => {
    const files: Record<string, string> = {
      'project.godot': '[application]\nconfig/name="FallbackCapTest"\n',
      'scripts/boss.gd': [
        'class_name Boss',
        'extends Node',
        'signal boss_defeated',
        'func die() -> void:',
        '\tboss_defeated.emit()',
      ].join('\n'),
      'scripts/level.gd': [
        'extends Node',
        'func watch(untyped_boss) -> void:',
        '\tuntyped_boss.boss_defeated.connect(_on_boss_defeated)',
        '\t$Door.triggered.connect(_on_ambiguous_triggered)',
        '',
        'func _on_boss_defeated() -> void:',
        '\tpass',
        '',
        'func _on_ambiguous_triggered() -> void:',
        '\tpass',
      ].join('\n'),
      'scripts/door.gd': [
        'class_name Door',
        'extends Node',
        'signal triggered',
        'func open() -> void:',
        '\ttriggered.emit()',
      ].join('\n'),
      'scripts/trap.gd': [
        'class_name Trap',
        'extends Node',
        'signal triggered',
        'func snap() -> void:',
        '\ttriggered.emit()',
      ].join('\n'),
      'scripts/clock.gd': [
        'class_name Clock',
        'extends Node',
        'signal tick',
        'func pulse() -> void:',
        '\ttick.emit()',
      ].join('\n'),
    };

    for (let i = 1; i <= 7; i++) {
      files[`scripts/listener_${i}.gd`] = [
        'extends Node',
        'var clock: Clock',
        'func _ready() -> void:',
        `\tclock.tick.connect(_on_tick_${i})`,
        `func _on_tick_${i}() -> void:`,
        '\tpass',
      ].join('\n');
    }

    tmpDir = createProject(files);
    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const methods = cg.getNodesByKind('method');
    const fns = cg.getNodesByKind('function');

    const bossDie = methods.find((n) => n.name === 'die' && n.filePath.endsWith('boss.gd'));
    const onBossDefeated = fns.find((n) => n.name === '_on_boss_defeated');
    expect(bossDie).toBeDefined();
    expect(onBossDefeated).toBeDefined();
    expect(cg.getOutgoingEdges(bossDie!.id).some((e) => e.kind === 'calls' && e.target === onBossDefeated!.id)).toBe(true);

    const doorOpen = methods.find((n) => n.name === 'open' && n.filePath.endsWith('door.gd'));
    const trapSnap = methods.find((n) => n.name === 'snap' && n.filePath.endsWith('trap.gd'));
    const onTriggered = fns.find((n) => n.name === '_on_ambiguous_triggered');
    expect(doorOpen).toBeDefined();
    expect(trapSnap).toBeDefined();
    expect(onTriggered).toBeDefined();
    expect(cg.getOutgoingEdges(doorOpen!.id).some((e) => e.kind === 'calls' && e.target === onTriggered!.id)).toBe(false);
    expect(cg.getOutgoingEdges(trapSnap!.id).some((e) => e.kind === 'calls' && e.target === onTriggered!.id)).toBe(false);

    const clockPulse = methods.find((n) => n.name === 'pulse' && n.filePath.endsWith('clock.gd'));
    const onTick1 = fns.find((n) => n.name === '_on_tick_1');
    expect(clockPulse).toBeDefined();
    expect(onTick1).toBeDefined();
    expect(cg.getOutgoingEdges(clockPulse!.id).some((e) => e.kind === 'calls' && e.target === onTick1!.id)).toBe(false);
  });

  it('links engine built-in signal connections via references without creating virtual signal nodes and updates on sync', async () => {
    tmpDir = createProject({
      'project.godot': '[application]\nconfig/name="BuiltinSignalTest"\n',
      'scripts/menu.gd': [
        'extends Control',
        '',
        'func _ready() -> void:',
        '\t$PlayButton.pressed.connect(_on_play_pressed)',
        '',
        'func _on_play_pressed() -> void:',
        '\tpass',
        '',
        'func _on_quit_pressed() -> void:',
        '\tpass',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const fns = cg.getNodesByKind('function');
    const ready = fns.find((n) => n.name === '_ready' && n.filePath.endsWith('menu.gd'));
    const onPlay = fns.find((n) => n.name === '_on_play_pressed');
    const onQuit = fns.find((n) => n.name === '_on_quit_pressed');
    expect(ready).toBeDefined();
    expect(onPlay).toBeDefined();
    expect(onQuit).toBeDefined();

    expect(cg.getNodesByKind('property').some((n) => n.name === 'pressed')).toBe(false);

    const readyRefs = cg.getOutgoingEdges(ready!.id).filter((e) => e.kind === 'references');
    expect(readyRefs.some((e) => e.target === onPlay!.id)).toBe(true);
    expect(readyRefs.some((e) => e.target === onQuit!.id)).toBe(false);

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/menu.gd'),
      [
        'extends Control',
        '',
        'func _ready() -> void:',
        '\t$QuitButton.pressed.connect(_on_quit_pressed)',
        '',
        'func _on_play_pressed() -> void:',
        '\tpass',
        '',
        'func _on_quit_pressed() -> void:',
        '\tpass',
      ].join('\n'),
      'utf-8',
    );
    await cg.sync();

    const readyAfter = cg.getNodesByKind('function').find((n) => n.name === '_ready' && n.filePath.endsWith('menu.gd'));
    const onPlayAfter = cg.getNodesByKind('function').find((n) => n.name === '_on_play_pressed');
    const onQuitAfter = cg.getNodesByKind('function').find((n) => n.name === '_on_quit_pressed');
    const refsAfter = cg.getOutgoingEdges(readyAfter!.id).filter((e) => e.kind === 'references');
    expect(refsAfter.some((e) => e.target === onQuitAfter!.id)).toBe(true);
    expect(refsAfter.some((e) => e.target === onPlayAfter!.id)).toBe(false);
  });

  it('treats multi-segment $Node/Path receivers as broken/untyped so unique-signal fallback works even when a matching class exists', async () => {
    tmpDir = createProject({
      'project.godot': '[application]\nconfig/name="NodePathSignalTest"\n',
      'scripts/hitbox.gd': [
        'class_name Hitbox',
        'extends Area2D',
      ].join('\n'),
      'scripts/boss.gd': [
        'extends Node',
        '',
        'signal died',
        '',
        'func die() -> void:',
        '\tdied.emit()',
      ].join('\n'),
      'scripts/level.gd': [
        'extends Node',
        '',
        'func _ready() -> void:',
        '\t$Player/Hitbox.died.connect(_on_died)',
        '',
        'func _on_died() -> void:',
        '\tpass',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const dieFn = cg.getNodesByKind('function').find((n) => n.name === 'die' && n.filePath.endsWith('boss.gd'));
    const onDiedFn = cg.getNodesByKind('function').find((n) => n.name === '_on_died' && n.filePath.endsWith('level.gd'));
    const readyFn = cg.getNodesByKind('function').find((n) => n.name === '_ready' && n.filePath.endsWith('level.gd'));
    const diedSig = cg.getNodesByKind('property').find((n) => n.name === 'died' && n.filePath.endsWith('boss.gd'));

    expect(dieFn).toBeDefined();
    expect(onDiedFn).toBeDefined();
    expect(readyFn).toBeDefined();
    expect(diedSig).toBeDefined();

    const incomingCalls = cg.getIncomingEdges(onDiedFn!.id).filter((e) => e.kind === 'calls');
    expect(incomingCalls.some((e) => e.source === dieFn!.id && e.provenance === 'heuristic')).toBe(true);

    const sigRefs = cg.getIncomingEdges(diedSig!.id).filter((e) => e.kind === 'references');
    expect(sigRefs.some((e) => e.source === readyFn!.id)).toBe(true);
  });

  it('does not unconditionally pair two untyped receivers in the same file for non-unique signals, and does not misattribute chained Autoload.child receivers', async () => {
    tmpDir = createProject({
      'project.godot': [
        '[application]',
        'config/name="ReceiverPrecisionTest"',
        '',
        '[autoload]',
        'Game="*res://scripts/game.gd"',
      ].join('\n'),
      'scripts/game.gd': [
        'extends Node',
        '',
        'var child: Node',
      ].join('\n'),
      'scripts/alpha.gd': [
        'class_name Alpha',
        'extends Node',
        '',
        'signal ping',
      ].join('\n'),
      'scripts/beta.gd': [
        'class_name Beta',
        'extends Node',
        '',
        'signal ping',
      ].join('\n'),
      'scripts/boss.gd': [
        'extends Node',
        '',
        'signal boss_defeated',
        '',
        'func finish_boss() -> void:',
        '\tboss_defeated.emit()',
      ].join('\n'),
      'scripts/coordinator.gd': [
        'extends Node',
        '',
        'func _ready() -> void:',
        '\t$ChildB.ping.connect(_on_ping)',
        '\tGame.child.boss_defeated.connect(_on_boss_defeated)',
        '',
        'func trigger() -> void:',
        '\t$ChildA.ping.emit()',
        '',
        'func _on_ping() -> void:',
        '\tpass',
        '',
        'func _on_boss_defeated() -> void:',
        '\tpass',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const triggerFn = cg.getNodesByKind('function').find((n) => n.name === 'trigger')!;
    const onPingFn = cg.getNodesByKind('function').find((n) => n.name === '_on_ping')!;
    const finishBossFn = cg.getNodesByKind('function').find((n) => n.name === 'finish_boss')!;
    const onBossDefeatedFn = cg.getNodesByKind('function').find((n) => n.name === '_on_boss_defeated')!;

    // Non-unique `ping` with two untyped receivers in the same file must NOT pair
    expect(
      cg.getIncomingEdges(onPingFn.id).some((e) => e.kind === 'calls' && e.source === triggerFn.id),
    ).toBe(false);

    // Chained `Game.child.boss_defeated.connect(...)` must NOT be misattributed to `Game`,
    // allowing project-wide unique `boss_defeated` fallback to connect `finish_boss` -> `_on_boss_defeated`
    expect(
      cg
        .getIncomingEdges(onBossDefeatedFn.id)
        .some((e) => e.kind === 'calls' && e.source === finishBossFn.id && e.provenance === 'heuristic'),
    ).toBe(true);
  });
});
