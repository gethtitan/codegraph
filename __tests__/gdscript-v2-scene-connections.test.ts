/**
 * GDScript v2 end-to-end tests: Scene Connection ([connection]) handler resolution.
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

describe('GDScript v2: Scene Connection ([connection]) handler resolution', () => {
  it('resolves direct [connection] on root and child nodes with attached .gd scripts to heuristic calls edges', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gd-conn-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="ConnTest"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/main.gd'),
      'extends Node2D\n\nfunc _on_play_pressed() -> void:\n\tpass\n\nfunc unused_fn() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/hud.gd'),
      'class_name HUDController\nextends CanvasLayer\n\nfunc _on_enemy_died() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/main.tscn'),
      '[gd_scene load_steps=3 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/main.gd" id="1_main"]\n' +
        '[ext_resource type="Script" path="res://scripts/hud.gd" id="2_hud"]\n\n' +
        '[node name="Main" type="Node2D"]\n' +
        'script = ExtResource("1_main")\n\n' +
        '[node name="UI" type="Control" parent="."]\n' +
        '[node name="PlayButton" type="Button" parent="UI"]\n' +
        '[node name="HUD" type="CanvasLayer" parent="UI"]\n' +
        'script = ExtResource("2_hud")\n' +
        '[node name="Enemy" type="Node2D" parent="."]\n\n' +
        '[connection signal="pressed" from="UI/PlayButton" to="." method="_on_play_pressed"]\n' +
        '[connection signal="died" from="Enemy" to="UI/HUD" method="_on_enemy_died"]\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const mainScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/main.tscn');
    const onPlay = cg.getNodesInFile('scripts/main.gd').find((n) => n.name === '_on_play_pressed');
    const unusedFn = cg.getNodesInFile('scripts/main.gd').find((n) => n.name === 'unused_fn');
    const onEnemyDied = cg.getNodesInFile('scripts/hud.gd').find((n) => n.name === '_on_enemy_died');

    expect(mainScene).toBeDefined();
    expect(onPlay).toBeDefined();
    expect(unusedFn).toBeDefined();
    expect(onEnemyDied).toBeDefined();

    const out = cg.getOutgoingEdges(mainScene!.id);
    const playEdge = out.find((e) => e.kind === 'calls' && e.target === onPlay!.id);
    const diedEdge = out.find((e) => e.kind === 'calls' && e.target === onEnemyDied!.id);

    expect(playEdge).toBeDefined();
    expect(playEdge!.provenance).toBe('heuristic');
    expect(diedEdge).toBeDefined();
    expect(diedEdge!.provenance).toBe('heuristic');

    // Unconnected function must not receive a calls edge from the scene
    expect(out.some((e) => e.kind === 'calls' && e.target === unusedFn!.id)).toBe(false);
  });

  it('follows instanced child .tscn sub-scenes (including nested sub-scenes) and guards against cycles', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gd-conn-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="SubSceneConn"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/leaf_hud.gd'),
      'extends Control\n\nfunc _on_score_changed() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/leaf_hud.tscn'),
      '[gd_scene load_steps=2 format=3 uid="uid://leafhud1"]\n\n' +
        '[ext_resource type="Script" path="res://scripts/leaf_hud.gd" id="1_leaf"]\n\n' +
        '[node name="LeafHUD" type="Control"]\n' +
        'script = ExtResource("1_leaf")\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/wrapper_hud.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n' +
        '[ext_resource type="PackedScene" uid="uid://leafhud1" id="1_wrap"]\n\n' +
        '[node name="WrapperHUD" instance=ExtResource("1_wrap")]\n',
    );
    // Cyclic sub-scenes: cycle_a -> cycle_b -> cycle_a (neither has a script)
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/cycle_a.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n' +
        '[ext_resource type="PackedScene" path="res://scenes/cycle_b.tscn" id="1_b"]\n\n' +
        '[node name="CycleA" instance=ExtResource("1_b")]\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/cycle_b.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n' +
        '[ext_resource type="PackedScene" path="res://scenes/cycle_a.tscn" id="1_a"]\n\n' +
        '[node name="CycleB" instance=ExtResource("1_a")]\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scenes/level.tscn'),
      '[gd_scene load_steps=3 format=3]\n\n' +
        '[ext_resource type="PackedScene" path="res://scenes/wrapper_hud.tscn" id="1_hud"]\n' +
        '[ext_resource type="PackedScene" path="res://scenes/cycle_a.tscn" id="2_cyc"]\n\n' +
        '[node name="Level" type="Node2D"]\n\n' +
        '[node name="HUD" parent="." instance=ExtResource("1_hud")]\n' +
        '[node name="CyclicNode" parent="." instance=ExtResource("2_cyc")]\n' +
        '[node name="Player" type="Node2D" parent="."]\n\n' +
        '[connection signal="scored" from="Player" to="HUD" method="_on_score_changed"]\n' +
        '[connection signal="ping" from="Player" to="CyclicNode" method="_on_ping"]\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const levelScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/level.tscn');
    const onScore = cg.getNodesInFile('scripts/leaf_hud.gd').find((n) => n.name === '_on_score_changed');

    expect(levelScene).toBeDefined();
    expect(onScore).toBeDefined();

    const out = cg.getOutgoingEdges(levelScene!.id);
    const scoreEdge = out.find((e) => e.kind === 'calls' && e.target === onScore!.id);
    expect(scoreEdge).toBeDefined();
    expect(scoreEdge!.provenance).toBe('heuristic');
  });

  it('walks Script Class and path-extended base script extends chains to locate inherited handler methods', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gd-conn-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="InheritConn"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/base_entity.gd'),
      'class_name BaseEntity\nextends Node2D\n\nfunc _on_hit() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/boss.gd'),
      'extends BaseEntity\n\nfunc _ready() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/anon_base.gd'),
      'extends Node\n\nfunc _on_reset() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/anon_child.gd'),
      'extends "res://scripts/anon_base.gd"\n\nfunc _ready() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/arena.tscn'),
      '[gd_scene load_steps=3 format=3]\r\n\r\n' +
        '[ext_resource type="Script" path="res://scripts/boss.gd" id="1_boss"]\r\n' +
        '[ext_resource type="Script" path="res://scripts/anon_child.gd" id="2_anon"]\r\n\r\n' +
        '[node name="Arena" type="Node2D"]\r\n\r\n' +
        '[node name="Boss" type="Node2D" parent="."]\r\n' +
        'script = ExtResource("1_boss")\r\n\r\n' +
        '[node name="Manager" type="Node" parent="."]\r\n' +
        'script = ExtResource("2_anon")\r\n\r\n' +
        '[connection signal="damaged" from="." to="Boss" method="_on_hit"]\r\n' +
        '[connection signal="restart" from="." to="Manager" method="_on_reset"]\r\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const arenaScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/arena.tscn');
    const onHit = cg.getNodesInFile('scripts/base_entity.gd').find((n) => n.name === '_on_hit');
    const onReset = cg.getNodesInFile('scripts/anon_base.gd').find((n) => n.name === '_on_reset');

    expect(arenaScene).toBeDefined();
    expect(onHit).toBeDefined();
    expect(onReset).toBeDefined();

    const out = cg.getOutgoingEdges(arenaScene!.id);
    expect(out.some((e) => e.kind === 'calls' && e.target === onHit!.id && e.provenance === 'heuristic')).toBe(true);
    expect(out.some((e) => e.kind === 'calls' && e.target === onReset!.id && e.provenance === 'heuristic')).toBe(true);
  });

  it('fails gracefully for connections to unscripted nodes, missing nodes, or nonexistent methods without fabricating bogus edges', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gd-conn-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="MissingConn"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/player.gd'),
      'extends CharacterBody2D\n\nfunc _ready() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/decoy.gd'),
      'extends Node\n\nfunc _on_ghost() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/broken.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/player.gd" id="1_p"]\n\n' +
        '[node name="Broken" type="Node2D"]\n' +
        '[node name="Player" type="CharacterBody2D" parent="."]\n' +
        'script = ExtResource("1_p")\n' +
        '[node name="Unscripted" type="Node" parent="."]\n\n' +
        '[connection signal="a" from="." to="Unscripted" method="_on_ghost"]\n' +
        '[connection signal="b" from="." to="DoesNotExist" method="_on_ghost"]\n' +
        '[connection signal="c" from="." to="Player" method="_on_nonexistent"]\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const brokenScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/broken.tscn');
    expect(brokenScene).toBeDefined();
    const out = cg.getOutgoingEdges(brokenScene!.id);
    const callEdges = out.filter((e) => e.kind === 'calls');
    expect(callEdges).toHaveLength(0);
  });

  it('refreshes Scene Connection edges on incremental sync() when a .tscn connection changes', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gd-conn-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="SyncConn"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/ctrl.gd'),
      'extends Node\n\nfunc _on_first() -> void:\n\tpass\n\nfunc _on_second() -> void:\n\tpass\n',
    );
    const tscnPath = path.join(tmpDir, 'scenes/ui.tscn');
    fs.writeFileSync(
      tscnPath,
      '[gd_scene load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/ctrl.gd" id="1_ctrl"]\n\n' +
        '[node name="UI" type="Control"]\n' +
        'script = ExtResource("1_ctrl")\n\n' +
        '[node name="Btn" type="Button" parent="."]\n\n' +
        '[connection signal="pressed" from="Btn" to="." method="_on_first"]\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const uiScene = cg.getNodesByKind('file').find((n) => n.filePath === 'scenes/ui.tscn')!;
    const firstFn = cg.getNodesInFile('scripts/ctrl.gd').find((n) => n.name === '_on_first')!;
    const secondFn = cg.getNodesInFile('scripts/ctrl.gd').find((n) => n.name === '_on_second')!;

    const firstEdge = cg
      .getOutgoingEdges(uiScene.id)
      .find((e) => e.kind === 'calls' && e.target === firstFn.id);
    expect(firstEdge).toBeDefined();
    expect(firstEdge!.metadata?.registeredAt).toBe('scenes/ui.tscn:10');
    expect(cg.getOutgoingEdges(uiScene.id).some((e) => e.kind === 'calls' && e.target === secondFn.id)).toBe(false);

    // Update [connection] to point to _on_second instead of _on_first
    fs.writeFileSync(
      tscnPath,
      '[gd_scene load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/ctrl.gd" id="1_ctrl"]\n\n' +
        '[node name="UI" type="Control"]\n' +
        'script = ExtResource("1_ctrl")\n\n' +
        '[node name="Btn" type="Button" parent="."]\n\n' +
        '[connection signal="pressed" from="Btn" to="." method="_on_second"]\n',
    );

    await cg.sync();

    const updatedOut = cg.getOutgoingEdges(uiScene.id);
    expect(updatedOut.some((e) => e.kind === 'calls' && e.target === firstFn.id)).toBe(false);
    expect(updatedOut.some((e) => e.kind === 'calls' && e.target === secondFn.id)).toBe(true);
  });
});
