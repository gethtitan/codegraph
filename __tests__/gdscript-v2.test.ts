/**
 * GDScript v2 end-to-end tests.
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

describe('GDScript v2: Coarse Scene File (.tscn) and Custom Resource (.tres) indexing', () => {
  it('indexes .tscn at coarse file granularity without component nodes and links attached .gd scripts (res:// & uid://) and child .tscn sub-scenes', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-v2-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Sample"\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/main.gd'),
      'extends Node2D\n\nfunc _ready() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/enemy.gd'),
      'class_name Enemy\nextends CharacterBody2D\n\nfunc take_damage() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/enemy.gd.uid'),
      'uid://enemyscript123\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scenes/weapon.tscn'),
      '[gd_scene format=3 uid="uid://weaponscene1"]\n\n' +
        '[node name="Weapon" type="Node2D"]\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/weapon.tscn.uid'),
      'uid://weaponscene1\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scenes/main.tscn'),
      '[gd_scene load_steps=4 format=3 uid="uid://mainscene1"]\n\n' +
        '[ext_resource type="Script" path="res://scripts/main.gd" id="1_main"]\n' +
        '[ext_resource type="Script" uid="uid://enemyscript123" path="uid://enemyscript123" id="2_enemy"]\n' +
        '[ext_resource type="PackedScene" uid="uid://weaponscene1" path="res://scenes/weapon.tscn" id="3_weapon"]\n\n' +
        '[node name="Main" type="Node2D"]\n' +
        'script = ExtResource("1_main")\n\n' +
        '[node name="UI" type="VBoxContainer" parent="."]\n' +
        '[node name="Title" type="Label" parent="UI"]\n\n' +
        '[node name="Enemy" type="CharacterBody2D" parent="."]\n' +
        'script = ExtResource("2_enemy")\n\n' +
        '[node name="WeaponInstance" parent="." instance=ExtResource("3_weapon")]\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    // Coarse granularity: zero component nodes emitted for scene-tree nodes (UI, Title, etc.)
    expect(cg.getNodesByKind('component')).toHaveLength(0);

    const files = cg.getNodesByKind('file');
    const mainScene = files.find((n) => n.filePath === 'scenes/main.tscn');
    const weaponScene = files.find((n) => n.filePath === 'scenes/weapon.tscn');
    const mainScript = files.find((n) => n.filePath === 'scripts/main.gd');
    const enemyScript = files.find((n) => n.filePath === 'scripts/enemy.gd');

    expect(mainScene).toBeDefined();
    expect(weaponScene).toBeDefined();
    expect(mainScript).toBeDefined();
    expect(enemyScript).toBeDefined();

    // Scene File -> attached .gd scripts (res:// and uid://)
    const outgoing = cg.getOutgoingEdges(mainScene!.id);
    const enemyClass = cg.getNodesByKind('class').find((n) => n.name === 'Enemy');

    expect(outgoing.some((e) => e.target === mainScript!.id)).toBe(true);
    expect(
      outgoing.some((e) => e.target === enemyScript!.id || e.target === enemyClass?.id),
    ).toBe(true);

    // Scene File -> instanced child .tscn sub-scene (instantiates)
    expect(
      outgoing.some((e) => e.kind === 'instantiates' && e.target === weaponScene!.id),
    ).toBe(true);
  });

  it('indexes script-backed Custom Resource .tres files and skips pure engine-asset .tres files with zero nodes and zero edges', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-v2-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.mkdirSync(path.join(tmpDir, 'data'));
    fs.mkdirSync(path.join(tmpDir, 'assets'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Sample"\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/weapon_data.gd'),
      'class_name WeaponData\nextends Resource\n\n@export var damage: int = 10\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/item_data.gd'),
      'extends Resource\n\n@export var weight: float = 1.0\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/item_data.gd.uid'),
      'uid://itemdatauid1\n',
    );

    // Custom Resource with res:// script + script_class
    fs.writeFileSync(
      path.join(tmpDir, 'data/sword.tres'),
      '[gd_resource type="Resource" script_class="WeaponData" load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/weapon_data.gd" id="1_wpn"]\n\n' +
        '[resource]\n' +
        'script = ExtResource("1_wpn")\n' +
        'damage = 25\n',
    );

    // Custom Resource with uid:// script
    fs.writeFileSync(
      path.join(tmpDir, 'data/potion.tres'),
      '[gd_resource type="Resource" load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" uid="uid://itemdatauid1" id="1_itm"]\n\n' +
        '[resource]\n' +
        'script = ExtResource("1_itm")\n' +
        'weight = 0.5\n',
    );

    // Pure engine assets that MUST be skipped completely
    fs.writeFileSync(
      path.join(tmpDir, 'assets/ui_theme.tres'),
      '[gd_resource type="Theme" load_steps=2 format=3]\n\n' +
        '[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_1"]\n' +
        'bg_color = Color(0.2, 0.2, 0.2, 1)\n\n' +
        '[resource]\n' +
        'Panel/styles/panel = SubResource("StyleBoxFlat_1")\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'assets/walk_anim.tres'),
      '[gd_resource type="Animation" format=3]\n\n' +
        '[resource]\n' +
        'length = 1.0\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'assets/tiles.tres'),
      '[gd_resource type="TileSet" format=3]\n\n[resource]\ntile_size = Vector2i(16, 16)\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const swordTres = files.find((n) => n.filePath === 'data/sword.tres');
    const potionTres = files.find((n) => n.filePath === 'data/potion.tres');
    const weaponClass = cg.getNodesByKind('class').find((n) => n.name === 'WeaponData');
    const itemScript = files.find((n) => n.filePath === 'scripts/item_data.gd');

    expect(swordTres).toBeDefined();
    expect(potionTres).toBeDefined();
    expect(weaponClass).toBeDefined();
    expect(itemScript).toBeDefined();

    // Pure engine-asset .tres files produce ZERO nodes and ZERO tracked files
    expect(files.find((n) => n.filePath === 'assets/ui_theme.tres')).toBeUndefined();
    expect(files.find((n) => n.filePath === 'assets/walk_anim.tres')).toBeUndefined();
    expect(files.find((n) => n.filePath === 'assets/tiles.tres')).toBeUndefined();
    expect(cg.getNodesInFile('assets/ui_theme.tres')).toHaveLength(0);
    expect(cg.getNodesInFile('assets/walk_anim.tres')).toHaveLength(0);
    expect(cg.getNodesInFile('assets/tiles.tres')).toHaveLength(0);
    expect(cg.searchNodes('ui_theme')).toHaveLength(0);
    expect(cg.searchNodes('walk_anim')).toHaveLength(0);
    expect(cg.searchNodes('tiles')).toHaveLength(0);

    // Custom Resource -> backing .gd script edges
    const swordOut = cg.getOutgoingEdges(swordTres!.id);
    expect(
      swordOut.some(
        (e) =>
          (e.kind === 'instantiates' || e.kind === 'references') &&
          e.target === weaponClass!.id,
      ),
    ).toBe(true);

    const potionOut = cg.getOutgoingEdges(potionTres!.id);
    expect(
      potionOut.some(
        (e) =>
          (e.kind === 'instantiates' || e.kind === 'references') &&
          e.target === itemScript!.id,
      ),
    ).toBe(true);
  });

  it('handles CRLF line endings and uid:// sidecar references to .tscn sub-scenes', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-v2-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\r\n\r\n[application]\r\nconfig/name="CRLF"\r\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/hud.gd'),
      'extends CanvasLayer\r\n\r\nfunc refresh() -> void:\r\n\tpass\r\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/hud.tscn'),
      '[gd_scene load_steps=2 format=3]\r\n\r\n' +
        '[ext_resource type="Script" path="res://scripts/hud.gd" id="1"]\r\n\r\n' +
        '[node name="HUD" type="CanvasLayer"]\r\n' +
        'script = ExtResource("1")\r\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/hud.tscn.uid'),
      'uid://hudscene999\r\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/level.tscn'),
      '[gd_scene load_steps=2 format=3]\r\n\r\n' +
        '[ext_resource type="PackedScene" uid="uid://hudscene999" id="1_hud"]\r\n\r\n' +
        '[node name="Level" type="Node2D"]\r\n\r\n' +
        '[node name="HUD" parent="." instance=ExtResource("1_hud")]\r\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const levelScene = files.find((n) => n.filePath === 'scenes/level.tscn');
    const hudScene = files.find((n) => n.filePath === 'scenes/hud.tscn');
    const hudScript = files.find((n) => n.filePath === 'scripts/hud.gd');

    expect(levelScene).toBeDefined();
    expect(hudScene).toBeDefined();
    expect(hudScript).toBeDefined();

    const levelOut = cg.getOutgoingEdges(levelScene!.id);
    expect(
      levelOut.some((e) => e.kind === 'instantiates' && e.target === hudScene!.id),
    ).toBe(true);

    const hudOut = cg.getOutgoingEdges(hudScene!.id);
    expect(hudOut.some((e) => e.target === hudScript!.id)).toBe(true);
  });

  it('skips .tres files whose script assignment is only in [sub_resource] or points to a non-.gd script', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-v2-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.mkdirSync(path.join(tmpDir, 'assets'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="TresGate"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/helper.gd'),
      'extends Resource\n\n@export var value: int = 1\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/Item.cs'),
      'public class Item {}\n',
    );

    // [sub_resource] carries a .gd script, but top-level [resource] is a pure engine Theme
    fs.writeFileSync(
      path.join(tmpDir, 'assets/sub_only.tres'),
      '[gd_resource type="Theme" load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/helper.gd" id="1"]\n\n' +
        '[sub_resource type="Resource" id="SubResource_1"]\n' +
        'script = ExtResource("1")\n\n' +
        '[resource]\n' +
        'default_font_size = 16\n',
    );

    // Top-level [resource] points to a C# script, not a .gd script
    fs.writeFileSync(
      path.join(tmpDir, 'assets/csharp_item.tres'),
      '[gd_resource type="Resource" load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/Item.cs" id="1"]\n\n' +
        '[resource]\n' +
        'script = ExtResource("1")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    expect(files.some((n) => n.filePath === 'assets/sub_only.tres')).toBe(false);
    expect(files.some((n) => n.filePath === 'assets/csharp_item.tres')).toBe(false);
  });
});
