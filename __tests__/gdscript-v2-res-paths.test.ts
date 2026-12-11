/**
 * GDScript v2 end-to-end tests: .gd Resource Path resolution to .tscn and .tres.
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

describe('GDScript v2: .gd Resource Path (res:// & uid://) to .tscn and .tres', () => {
  it('resolves literal preload("res://...") and load("res://...") to .tscn Scene Files and script-backed Custom Resource .tres files', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-v2-res-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.mkdirSync(path.join(tmpDir, 'data'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Sample"\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scenes/bullet.tscn'),
      '[gd_scene format=3]\n\n[node name="Bullet" type="Area2D"]\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/hud.tscn'),
      '[gd_scene format=3]\n\n[node name="HUD" type="Control"]\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/item_data.gd'),
      'class_name ItemData\nextends Resource\n\n@export var title: String = ""\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'data/sword.tres'),
      '[gd_resource type="Resource" script_class="ItemData" load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/item_data.gd" id="1_item"]\n\n' +
        '[resource]\nscript = ExtResource("1_item")\ntitle = "Sword"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'data/shield.tres'),
      '[gd_resource type="Resource" script_class="ItemData" load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/item_data.gd" id="1_item"]\n\n' +
        '[resource]\nscript = ExtResource("1_item")\ntitle = "Shield"\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/player.gd'),
      'extends CharacterBody2D\n\n' +
        'const BULLET_SCENE = preload("res://scenes/bullet.tscn")\n' +
        'var sword_data = preload("res://data/sword.tres")\n\n' +
        'func open_hud() -> void:\n' +
        '\tvar hud = load("res://scenes/hud.tscn")\n' +
        '\tvar shield = load("res://data/shield.tres")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const playerFile = files.find((n) => n.filePath === 'scripts/player.gd');
    const bulletScene = files.find((n) => n.filePath === 'scenes/bullet.tscn');
    const hudScene = files.find((n) => n.filePath === 'scenes/hud.tscn');
    const swordRes = files.find((n) => n.filePath === 'data/sword.tres');
    const shieldRes = files.find((n) => n.filePath === 'data/shield.tres');

    expect(playerFile).toBeDefined();
    expect(bulletScene).toBeDefined();
    expect(hudScene).toBeDefined();
    expect(swordRes).toBeDefined();
    expect(shieldRes).toBeDefined();

    const importTargets = cg
      .getOutgoingEdges(playerFile!.id)
      .filter((e) => e.kind === 'imports')
      .map((e) => e.target);

    expect(importTargets).toContain(bulletScene!.id);
    expect(importTargets).toContain(hudScene!.id);
    expect(importTargets).toContain(swordRes!.id);
    expect(importTargets).toContain(shieldRes!.id);
  });

  it('resolves literal preload("uid://...") and load("uid://...") through .tscn.uid and .tres.uid sidecar files', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-v2-res-'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.mkdirSync(path.join(tmpDir, 'data'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Sample"\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scenes/enemy.tscn'),
      '[gd_scene format=3]\n\n[node name="Enemy" type="CharacterBody2D"]\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/enemy.tscn.uid'),
      'uid://enemy_scene_uid\r\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/stats.gd'),
      'class_name Stats\nextends Resource\n\n@export var hp: int = 10\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'data/boss_stats.tres'),
      '[gd_resource type="Resource" script_class="Stats" load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://scripts/stats.gd" id="1_stats"]\n\n' +
        '[resource]\nscript = ExtResource("1_stats")\nhp = 500\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'data/boss_stats.tres.uid'),
      'uid://boss_stats_uid\r\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/spawner.gd'),
      'extends Node\n\n' +
        'const ENEMY_SCENE = preload("uid://enemy_scene_uid")\n\n' +
        'func get_boss_stats() -> Resource:\n' +
        '\treturn load("uid://boss_stats_uid")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const spawnerFile = files.find((n) => n.filePath === 'scripts/spawner.gd');
    const enemyScene = files.find((n) => n.filePath === 'scenes/enemy.tscn');
    const bossStats = files.find((n) => n.filePath === 'data/boss_stats.tres');

    expect(spawnerFile).toBeDefined();
    expect(enemyScene).toBeDefined();
    expect(bossStats).toBeDefined();

    const importTargets = cg
      .getOutgoingEdges(spawnerFile!.id)
      .filter((e) => e.kind === 'imports')
      .map((e) => e.target);

    expect(importTargets).toContain(enemyScene!.id);
    expect(importTargets).toContain(bossStats!.id);
  });

  it('skips pure engine-asset .tres files, textures, audio, shaders, and dynamic paths without bogus nodes or false edges', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-v2-res-'));
    fs.mkdirSync(path.join(tmpDir, 'assets'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.mkdirSync(path.join(tmpDir, 'scenes'));

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Sample"\n',
    );

    // Pure engine-asset .tres (Theme) with sidecar .tres.uid
    fs.writeFileSync(
      path.join(tmpDir, 'assets/ui_theme.tres'),
      '[gd_resource type="Theme" format=3 uid="uid://theme_asset_uid"]\n\n[resource]\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'assets/ui_theme.tres.uid'),
      'uid://theme_asset_uid\n',
    );
    // Pure engine-asset .tres (StyleBoxFlat)
    fs.writeFileSync(
      path.join(tmpDir, 'assets/panel.tres'),
      '[gd_resource type="StyleBoxFlat" format=3]\n\n[resource]\nbg_color = Color(0.1, 0.1, 0.1, 1)\n',
    );
    // Non-script assets
    fs.writeFileSync(path.join(tmpDir, 'assets/hero.png'), '');
    fs.writeFileSync(path.join(tmpDir, 'assets/jump.wav'), '');
    fs.writeFileSync(path.join(tmpDir, 'assets/flash.gdshader'), 'shader_type canvas_item;\n');
    // Decoy scene that must NOT be linked via dynamic path concatenation
    fs.writeFileSync(
      path.join(tmpDir, 'scenes/level_1.tscn'),
      '[gd_scene format=3]\n\n[node name="Level1" type="Node2D"]\n',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/loader.gd'),
      'extends Node\n\n' +
        'const THEME_RES = preload("res://assets/ui_theme.tres")\n' +
        'const THEME_UID = preload("uid://theme_asset_uid")\n' +
        'const PANEL_RES = load("res://assets/panel.tres")\n' +
        'const HERO_TEX = preload("res://assets/hero.png")\n' +
        'const JUMP_SFX = load("res://assets/jump.wav")\n' +
        'const FLASH_SHADER = preload("res://assets/flash.gdshader")\n\n' +
        'func load_dynamic(level_name: String) -> Resource:\n' +
        '\treturn load("res://scenes/" + level_name + ".tscn")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const loaderFile = files.find((n) => n.filePath === 'scripts/loader.gd');
    expect(loaderFile).toBeDefined();

    // Engine-asset .tres and non-script assets must not produce file nodes
    expect(
      files.some(
        (n) =>
          n.filePath === 'assets/ui_theme.tres' ||
          n.filePath === 'assets/panel.tres' ||
          n.filePath.endsWith('.png') ||
          n.filePath.endsWith('.wav') ||
          n.filePath.endsWith('.gdshader'),
      ),
    ).toBe(false);

    // No bogus import nodes or false imports edges
    expect(cg.getOutgoingEdges(loaderFile!.id).filter((e) => e.kind === 'imports')).toEqual([]);
    expect(cg.getNodesByKind('import')).toEqual([]);
  });
});
