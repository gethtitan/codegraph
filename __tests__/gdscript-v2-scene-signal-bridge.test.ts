/**
 * GDScript v2 end-to-end tests: Bridge Scene Connection custom Signals into Signal synthesizer.
 *
 * Exercises the public CodeGraph indexing + query seam on temporary Godot
 * project directories (ADR-0001, ADR-0002, ADR-0003).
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gd-bridge-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

describe('GDScript v2: Scene Connection to Signal synthesizer bridge', () => {
  it('bridges custom Signal emit() in from-script through [connection] to handler in to-script while retaining Scene File edge', async () => {
    tmpDir = createProject({
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="BridgeTest"\n',
      'scripts/enemy.gd': [
        'extends Node2D',
        '',
        'signal died(points: int)',
        '',
        'func take_fatal_hit() -> void:',
        '\tdied.emit(100)',
        '',
        'func idle() -> void:',
        '\tpass',
      ].join('\n'),
      'scripts/hud.gd': [
        'extends CanvasLayer',
        '',
        'func _on_enemy_died(points: int) -> void:',
        '\tpass',
      ].join('\n'),
      'scenes/main.tscn': [
        '[gd_scene load_steps=3 format=3]',
        '',
        '[ext_resource type="Script" path="res://scripts/enemy.gd" id="1_enemy"]',
        '[ext_resource type="Script" path="res://scripts/hud.gd" id="2_hud"]',
        '',
        '[node name="Main" type="Node2D"]',
        '[node name="Enemy" type="Node2D" parent="."]',
        'script = ExtResource("1_enemy")',
        '[node name="HUD" type="CanvasLayer" parent="."]',
        'script = ExtResource("2_hud")',
        '',
        '[connection signal="died" from="Enemy" to="HUD" method="_on_enemy_died"]',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const mainScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/main.tscn');
    const takeFatalHit = cg.getNodesInFile('scripts/enemy.gd').find((n) => n.name === 'take_fatal_hit');
    const idleFn = cg.getNodesInFile('scripts/enemy.gd').find((n) => n.name === 'idle');
    const diedSignal = cg.getNodesInFile('scripts/enemy.gd').find((n) => n.name === 'died');
    const onEnemyDied = cg.getNodesInFile('scripts/hud.gd').find((n) => n.name === '_on_enemy_died');

    expect(mainScene).toBeDefined();
    expect(takeFatalHit).toBeDefined();
    expect(idleFn).toBeDefined();
    expect(diedSignal).toBeDefined();
    expect(onEnemyDied).toBeDefined();

    const incomingCalls = cg.getIncomingEdges(onEnemyDied!.id).filter((e) => e.kind === 'calls');
    const bridgedEdge = incomingCalls.find((e) => e.source === takeFatalHit!.id);
    const sceneEdge = incomingCalls.find((e) => e.source === mainScene!.id);

    expect(bridgedEdge).toBeDefined();
    expect(bridgedEdge!.provenance).toBe('heuristic');
    expect(sceneEdge).toBeDefined();
    expect(sceneEdge!.provenance).toBe('heuristic');

    // Non-emitting function must not be linked to the handler
    expect(incomingCalls.some((e) => e.source === idleFn!.id)).toBe(false);

    // Emitting function still references the Signal declaration
    const refsToSignal = cg.getIncomingEdges(diedSignal!.id).filter((e) => e.kind === 'references');
    expect(refsToSignal.some((e) => e.source === takeFatalHit!.id)).toBe(true);
  });

  it('bridges instanced sub-scene root script and inherited custom Signal while rejecting unrelated same-name signal decoys', async () => {
    tmpDir = createProject({
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="SubSceneBridge"\n',
      'scripts/base_actor.gd': [
        'class_name BaseActor',
        'extends Node2D',
        '',
        'signal health_depleted',
        '',
        'func die() -> void:',
        '\t# Inherited emitter',
        '\thealth_depleted.emit()',
      ].join('\n'),
      'scripts/boss.gd': [
        'extends BaseActor',
        '',
        'func phase_two_fail() -> void:',
        '\temit_signal("health_depleted")',
      ].join('\n'),
      'scripts/decoy_actor.gd': [
        'class_name DecoyActor',
        'extends Node2D',
        '',
        'signal health_depleted',
        '',
        'func decoy_die() -> void:',
        '\thealth_depleted.emit()',
      ].join('\n'),
      'scripts/stage_controller.gd': [
        'extends Node',
        '',
        'func _on_boss_defeated() -> void:',
        '\tpass',
      ].join('\n'),
      'scenes/boss.tscn': [
        '[gd_scene load_steps=2 format=3]',
        '',
        '[ext_resource type="Script" path="res://scripts/boss.gd" id="1_boss"]',
        '',
        '[node name="Boss" type="Node2D"]',
        'script = ExtResource("1_boss")',
      ].join('\n'),
      'scenes/stage.tscn': [
        '[gd_scene load_steps=3 format=3]',
        '',
        '[ext_resource type="PackedScene" path="res://scenes/boss.tscn" id="1_boss_scene"]',
        '[ext_resource type="Script" path="res://scripts/stage_controller.gd" id="2_ctrl"]',
        '',
        '[node name="Stage" type="Node"]',
        'script = ExtResource("2_ctrl")',
        '[node name="BossInstance" parent="." instance=ExtResource("1_boss_scene")]',
        '',
        '[connection signal="health_depleted" from="BossInstance" to="." method="_on_boss_defeated"]',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const stageScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/stage.tscn');
    const baseDie = cg.getNodesInFile('scripts/base_actor.gd').find((n) => n.name === 'die');
    const bossFail = cg.getNodesInFile('scripts/boss.gd').find((n) => n.name === 'phase_two_fail');
    const decoyDie = cg.getNodesInFile('scripts/decoy_actor.gd').find((n) => n.name === 'decoy_die');
    const onBossDefeated = cg
      .getNodesInFile('scripts/stage_controller.gd')
      .find((n) => n.name === '_on_boss_defeated');

    expect(stageScene).toBeDefined();
    expect(baseDie).toBeDefined();
    expect(bossFail).toBeDefined();
    expect(decoyDie).toBeDefined();
    expect(onBossDefeated).toBeDefined();

    const incomingCalls = cg.getIncomingEdges(onBossDefeated!.id).filter((e) => e.kind === 'calls');
    const callerIds = new Set(incomingCalls.map((e) => e.source));

    expect(callerIds.has(stageScene!.id)).toBe(true);
    expect(callerIds.has(bossFail!.id)).toBe(true);
    expect(callerIds.has(baseDie!.id)).toBe(true);
    // Unrelated class with same signal name must not be bridged
    expect(callerIds.has(decoyDie!.id)).toBe(false);
  });

  it('keeps engine built-in signal Scene Connections free of virtual signal nodes and spurious script edges', async () => {
    tmpDir = createProject({
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="EngineBuiltinBridge"\n',
      'scripts/menu.gd': [
        'extends Control',
        '',
        'func _on_play_pressed() -> void:',
        '\tpass',
        '',
        'func _on_custom_ready() -> void:',
        '\tpass',
      ].join('\n'),
      'scripts/helper.gd': [
        'extends Node',
        '',
        'func press_something() -> void:',
        '\tpass',
      ].join('\n'),
      'scenes/menu.tscn': [
        '[gd_scene load_steps=3 format=3]',
        '',
        '[ext_resource type="Script" path="res://scripts/menu.gd" id="1_menu"]',
        '[ext_resource type="Script" path="res://scripts/helper.gd" id="2_helper"]',
        '',
        '[node name="Menu" type="Control"]',
        'script = ExtResource("1_menu")',
        '[node name="PlayButton" type="Button" parent="."]',
        '[node name="Helper" type="Node" parent="."]',
        'script = ExtResource("2_helper")',
        '',
        '[connection signal="pressed" from="PlayButton" to="." method="_on_play_pressed"]',
        '[connection signal="ready" from="Helper" to="." method="_on_custom_ready"]',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const menuScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/menu.tscn');
    const onPlay = cg.getNodesInFile('scripts/menu.gd').find((n) => n.name === '_on_play_pressed');
    const onReady = cg.getNodesInFile('scripts/menu.gd').find((n) => n.name === '_on_custom_ready');

    expect(menuScene).toBeDefined();
    expect(onPlay).toBeDefined();
    expect(onReady).toBeDefined();

    // No virtual signal nodes fabricated for engine built-in signals
    const signals = cg
      .getNodesByKind('property')
      .filter((n) => n.name === 'pressed' || n.name === 'ready');
    expect(signals).toHaveLength(0);

    // Scene File retains its Scene Connection edges
    const playCallers = cg.getIncomingEdges(onPlay!.id).filter((e) => e.kind === 'calls');
    expect(playCallers).toHaveLength(1);
    expect(playCallers[0]!.source).toBe(menuScene!.id);

    const readyCallers = cg.getIncomingEdges(onReady!.id).filter((e) => e.kind === 'calls');
    expect(readyCallers).toHaveLength(1);
    expect(readyCallers[0]!.source).toBe(menuScene!.id);
  });

  it('refreshes bridged Scene Connection signal edges on incremental sync()', async () => {
    tmpDir = createProject({
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="SyncBridge"\n',
      'scripts/door.gd': [
        'extends Node2D',
        '',
        'signal opened',
        '',
        'func unlock() -> void:',
        '\topened.emit()',
      ].join('\n'),
      'scripts/audio.gd': [
        'extends Node',
        '',
        'func _on_door_opened() -> void:',
        '\tpass',
        '',
        'func _on_alt_opened() -> void:',
        '\tpass',
      ].join('\n'),
      'scenes/room.tscn': [
        '[gd_scene load_steps=3 format=3]',
        '',
        '[ext_resource type="Script" path="res://scripts/door.gd" id="1_door"]',
        '[ext_resource type="Script" path="res://scripts/audio.gd" id="2_audio"]',
        '',
        '[node name="Room" type="Node2D"]',
        '[node name="Door" type="Node2D" parent="."]',
        'script = ExtResource("1_door")',
        '[node name="Audio" type="Node" parent="."]',
        'script = ExtResource("2_audio")',
        '',
        '[connection signal="opened" from="Door" to="Audio" method="_on_door_opened"]',
      ].join('\n'),
    });

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const unlockFn = cg.getNodesInFile('scripts/door.gd').find((n) => n.name === 'unlock');
    const oldHandler = cg.getNodesInFile('scripts/audio.gd').find((n) => n.name === '_on_door_opened');
    const newHandler = cg.getNodesInFile('scripts/audio.gd').find((n) => n.name === '_on_alt_opened');

    expect(unlockFn).toBeDefined();
    expect(oldHandler).toBeDefined();
    expect(newHandler).toBeDefined();

    expect(
      cg.getOutgoingEdges(unlockFn!.id).some((e) => e.kind === 'calls' && e.target === oldHandler!.id),
    ).toBe(true);
    expect(
      cg.getOutgoingEdges(unlockFn!.id).some((e) => e.kind === 'calls' && e.target === newHandler!.id),
    ).toBe(false);

    // Rewire [connection] in .tscn to _on_alt_opened and sync
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/room.tscn'),
      [
        '[gd_scene load_steps=3 format=3]',
        '',
        '[ext_resource type="Script" path="res://scripts/door.gd" id="1_door"]',
        '[ext_resource type="Script" path="res://scripts/audio.gd" id="2_audio"]',
        '',
        '[node name="Room" type="Node2D"]',
        '[node name="Door" type="Node2D" parent="."]',
        'script = ExtResource("1_door")',
        '[node name="Audio" type="Node" parent="."]',
        'script = ExtResource("2_audio")',
        '',
        '[connection signal="opened" from="Door" to="Audio" method="_on_alt_opened"]',
      ].join('\n'),
    );

    await cg.sync();

    expect(
      cg.getOutgoingEdges(unlockFn!.id).some((e) => e.kind === 'calls' && e.target === oldHandler!.id),
    ).toBe(false);
    expect(
      cg.getOutgoingEdges(unlockFn!.id).some((e) => e.kind === 'calls' && e.target === newHandler!.id),
    ).toBe(true);
  });
});
