/**
 * GDScript end-to-end extraction and basic resolution tests.
 *
 * Exercises the public CodeGraph indexing + query seam on temporary Godot
 * project directories without custom extension configuration.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

describe('GDScript minimal extraction', () => {
  let tmpDir: string | undefined;
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  it('detects .gd files as gdscript automatically and attaches Anonymous Script functions directly to the file node', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/helper.gd'),
      'extends Node\n\n' +
        'func greet(label: String) -> String:\n' +
        '\treturn "hello " + label\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const helperFile = files.find((n) => n.filePath.endsWith('helper.gd'));
    expect(helperFile).toBeDefined();
    expect(helperFile?.language).toBe('gdscript');

    // Anonymous Script must NOT fabricate a class node.
    expect(cg.getNodesByKind('class')).toHaveLength(0);

    const fns = cg.getNodesByKind('function');
    const greet = fns.find((n) => n.name === 'greet');
    expect(greet).toBeDefined();
    expect(greet?.qualifiedName).toBe('greet');
    expect(greet?.signature).toBe('(label: String) -> String');

    const fileContains = cg
      .getOutgoingEdges(helperFile!.id)
      .filter((e) => e.kind === 'contains')
      .map((e) => e.target);
    expect(fileContains).toContain(greet!.id);
  });

  it('represents a Script Class (class_name) as a file-spanning class node containing top-level functions as method nodes', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/player.gd'),
      'class_name Player\n' +
        'extends Node2D\n\n' +
        'func take_damage(amount: int) -> void:\n' +
        '\tpass\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const classes = cg.getNodesByKind('class');
    const player = classes.find((n) => n.name === 'Player');
    expect(player).toBeDefined();
    expect(player?.startLine).toBe(1);
    expect(player?.endLine).toBeGreaterThanOrEqual(5);
    expect(player?.isExported).toBe(true);

    const methods = cg.getNodesByKind('method');
    const takeDamage = methods.find((n) => n.name === 'take_damage');
    expect(takeDamage).toBeDefined();
    expect(takeDamage?.qualifiedName).toBe('Player::take_damage');
    expect(takeDamage?.signature).toBe('(amount: int) -> void');

    // Should be a method, not a top-level function.
    expect(cg.getNodesByKind('function').find((n) => n.name === 'take_damage')).toBeUndefined();

    const classContains = cg
      .getOutgoingEdges(player!.id)
      .filter((e) => e.kind === 'contains')
      .map((e) => e.target);
    expect(classContains).toContain(takeDamage!.id);
  });

  it('extracts inner classes and their methods under a Script Class', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/entity.gd'),
      'class_name Entity\n' +
        'extends Node2D\n\n' +
        'class InnerHelper:\n' +
        '\tfunc format_label(prefix: String) -> String:\n' +
        '\t\treturn prefix\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const classes = cg.getNodesByKind('class');
    const entity = classes.find((n) => n.name === 'Entity');
    const inner = classes.find((n) => n.name === 'InnerHelper');
    expect(entity).toBeDefined();
    expect(inner).toBeDefined();
    expect(inner?.qualifiedName).toBe('Entity::InnerHelper');

    const entityContains = cg
      .getOutgoingEdges(entity!.id)
      .filter((e) => e.kind === 'contains')
      .map((e) => e.target);
    expect(entityContains).toContain(inner!.id);

    const methods = cg.getNodesByKind('method');
    const formatLabel = methods.find((n) => n.name === 'format_label');
    expect(formatLabel).toBeDefined();
    expect(formatLabel?.qualifiedName).toBe('Entity::InnerHelper::format_label');

    const innerContains = cg
      .getOutgoingEdges(inner!.id)
      .filter((e) => e.kind === 'contains')
      .map((e) => e.target);
    expect(innerContains).toContain(formatLabel!.id);
  });

  it('marks static func declarations with isStatic', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/factory.gd'),
      'class_name Factory\n\n' +
        'static func create_default() -> Factory:\n' +
        '\treturn Factory.new()\n\n' +
        'func instance_step() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/math_util.gd'),
      'static func clamp01(v: float) -> float:\n' +
        '\treturn clampf(v, 0.0, 1.0)\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const createDefault = cg.getNodesByKind('method').find((n) => n.name === 'create_default');
    expect(createDefault).toBeDefined();
    expect(createDefault?.isStatic).toBe(true);

    const instanceStep = cg.getNodesByKind('method').find((n) => n.name === 'instance_step');
    expect(instanceStep).toBeDefined();
    expect(instanceStep?.isStatic).toBe(false);

    const clamp01 = cg.getNodesByKind('function').find((n) => n.name === 'clamp01');
    expect(clamp01).toBeDefined();
    expect(clamp01?.isStatic).toBe(true);
  });

  it('extracts and resolves basic function and self method calls', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/runner.gd'),
      'extends Node\n\n' +
        'func _ready() -> void:\n' +
        '\tcompute_step(10)\n' +
        '\tself.setup_arena()\n\n' +
        'func compute_step(v: int) -> int:\n' +
        '\treturn v * 2\n\n' +
        'func setup_arena() -> void:\n' +
        '\tpass\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const fns = cg.getNodesByKind('function');
    const ready = fns.find((n) => n.name === '_ready');
    const computeStep = fns.find((n) => n.name === 'compute_step');
    const setupArena = fns.find((n) => n.name === 'setup_arena');
    expect(ready).toBeDefined();
    expect(computeStep).toBeDefined();
    expect(setupArena).toBeDefined();

    const readyCallees = cg
      .getOutgoingEdges(ready!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => e.target);
    expect(readyCallees).toContain(computeStep!.id);
    expect(readyCallees).toContain(setupArena!.id);
  });
});

describe('GDScript Resource Path imports and extends resolution', () => {
  let tmpDir: string | undefined;
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  it('resolves literal preload("res://...") and load("res://...") .gd scripts relative to the nearest enclosing project.godot', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    // Decoy at repo root outside the nested Godot project.
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'scripts/weapon.gd'), 'class_name DecoyWeapon\n');

    // Nested Godot project root.
    fs.mkdirSync(path.join(tmpDir, 'subgame/scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'subgame/project.godot'), 'config_version=5\n');
    fs.writeFileSync(
      path.join(tmpDir, 'subgame/scripts/weapon.gd'),
      'class_name Weapon\nfunc fire() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'subgame/scripts/armor.gd'),
      'class_name Armor\nfunc absorb() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'subgame/scripts/player.gd'),
      'class_name Player\n' +
        'const WeaponScript = preload("res://scripts/weapon.gd")\n\n' +
        'func equip() -> void:\n' +
        '\tvar armor_script = load("res://scripts/armor.gd")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const playerFile = files.find((n) => n.filePath === 'subgame/scripts/player.gd');
    const weaponFile = files.find((n) => n.filePath === 'subgame/scripts/weapon.gd');
    const armorFile = files.find((n) => n.filePath === 'subgame/scripts/armor.gd');
    const decoyWeaponFile = files.find((n) => n.filePath === 'scripts/weapon.gd');

    expect(playerFile).toBeDefined();
    expect(weaponFile).toBeDefined();
    expect(armorFile).toBeDefined();
    expect(decoyWeaponFile).toBeDefined();

    const importedTargets = cg
      .getOutgoingEdges(playerFile!.id)
      .filter((e) => e.kind === 'imports')
      .map((e) => e.target);

    expect(importedTargets).toContain(weaponFile!.id);
    expect(importedTargets).toContain(armorFile!.id);
    expect(importedTargets).not.toContain(decoyWeaponFile!.id);
  });

  it('resolves literal preload("uid://...") and load("uid://...") via sidecar .gd.uid files', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'project.godot'), 'config_version=5\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/inventory.gd'),
      'class_name Inventory\nfunc count() -> int:\n\treturn 0\n',
    );
    fs.writeFileSync(path.join(tmpDir, 'scripts/inventory.gd.uid'), 'uid://inv_uid_111\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/loot_table.gd'),
      'func roll() -> void:\n\tpass\n',
    );
    fs.writeFileSync(path.join(tmpDir, 'scripts/loot_table.gd.uid'), 'uid://loot_uid_222\r\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/chest.gd'),
      'class_name Chest\n' +
        'const Inv = preload("uid://inv_uid_111")\n\n' +
        'func open() -> void:\n' +
        '\tvar loot = load("uid://loot_uid_222")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const chestFile = files.find((n) => n.filePath === 'scripts/chest.gd');
    const invFile = files.find((n) => n.filePath === 'scripts/inventory.gd');
    const lootFile = files.find((n) => n.filePath === 'scripts/loot_table.gd');

    expect(chestFile).toBeDefined();
    expect(invFile).toBeDefined();
    expect(lootFile).toBeDefined();

    const importedTargets = cg
      .getOutgoingEdges(chestFile!.id)
      .filter((e) => e.kind === 'imports')
      .map((e) => e.target);

    expect(importedTargets).toContain(invFile!.id);
    expect(importedTargets).toContain(lootFile!.id);
  });

  it('skips dynamic path expressions and non-.gd resource paths without bogus nodes or false import edges', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'scenes'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'audio'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'project.godot'), 'config_version=5\n');
    fs.writeFileSync(path.join(tmpDir, 'icon.svg'), '<svg></svg>');
    fs.writeFileSync(path.join(tmpDir, 'icon.svg.import'), '[remap]\nuid="uid://svg_uid_999"\n');
    fs.writeFileSync(path.join(tmpDir, 'scenes/main.tscn'), '[gd_scene format=3]\n');
    fs.writeFileSync(path.join(tmpDir, 'audio/hit.wav'), '');
    fs.writeFileSync(path.join(tmpDir, 'scripts/dynamic_target.gd'), 'class_name DynamicTarget\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/loader.gd'),
      'extends Node\n' +
        'const ICON = preload("res://icon.svg")\n' +
        'const SCENE = preload("res://scenes/main.tscn")\n' +
        'const SFX = load("res://audio/hit.wav")\n' +
        'const ICON_UID = preload("uid://svg_uid_999")\n\n' +
        'func load_by_name(item_name: String) -> Resource:\n' +
        '\treturn load("res://scripts/" + item_name + ".gd")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const files = cg.getNodesByKind('file');
    const loaderFile = files.find((n) => n.filePath === 'scripts/loader.gd');
    expect(loaderFile).toBeDefined();

    // Non-.gd assets must not be indexed as nodes, and no import edges should be produced.
    expect(files.some((n) => n.filePath.endsWith('.svg') || n.filePath.endsWith('.tscn') || n.filePath.endsWith('.wav'))).toBe(false);
    expect(cg.getOutgoingEdges(loaderFile!.id).filter((e) => e.kind === 'imports')).toEqual([]);
    expect(cg.getNodesByKind('import')).toEqual([]);
  });

  it('resolves extends for Script Class, inner class, and script Resource Path while suppressing Engine Built-in Class virtual nodes', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'project.godot'), 'config_version=5\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/base_entity.gd'),
      'class_name BaseEntity\n' +
        'extends Node2D\n\n' +
        'class InnerHelper:\n' +
        '\tfunc help() -> void:\n' +
        '\t\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/anon_base.gd'),
      'extends Node\n' +
        'func ping() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/boss.gd'),
      'class_name Boss\n' +
        'extends BaseEntity\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/sub_helper.gd'),
      'class_name SubHelper\n' +
        'extends BaseEntity.InnerHelper\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/path_child.gd'),
      'class_name PathChild\n' +
        'extends "res://scripts/anon_base.gd"\n\n' +
        'class NestedChild extends BaseEntity:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/hero.gd'),
      'class_name Hero\n' +
        'extends CharacterBody2D\n\n' +
        'func Node2D() -> void:\n' +
        '\tpass\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const classes = cg.getNodesByKind('class');
    const files = cg.getNodesByKind('file');

    const baseEntity = classes.find((n) => n.name === 'BaseEntity');
    const innerHelper = classes.find((n) => n.name === 'InnerHelper');
    const boss = classes.find((n) => n.name === 'Boss');
    const subHelper = classes.find((n) => n.name === 'SubHelper');
    const pathChild = classes.find((n) => n.name === 'PathChild');
    const nestedChild = classes.find((n) => n.name === 'NestedChild');
    const hero = classes.find((n) => n.name === 'Hero');
    const anonBaseFile = files.find((n) => n.filePath === 'scripts/anon_base.gd');
    const pathChildFile = files.find((n) => n.filePath === 'scripts/path_child.gd');

    expect(baseEntity).toBeDefined();
    expect(innerHelper).toBeDefined();
    expect(boss).toBeDefined();
    expect(subHelper).toBeDefined();
    expect(pathChild).toBeDefined();
    expect(nestedChild).toBeDefined();
    expect(hero).toBeDefined();
    expect(anonBaseFile).toBeDefined();
    expect(pathChildFile).toBeDefined();

    // Script Class extends Script Class
    expect(
      cg.getOutgoingEdges(boss!.id).filter((e) => e.kind === 'extends').map((e) => e.target),
    ).toContain(baseEntity!.id);

    // Script Class extends inner class (BaseEntity.InnerHelper)
    expect(
      cg.getOutgoingEdges(subHelper!.id).filter((e) => e.kind === 'extends').map((e) => e.target),
    ).toContain(innerHelper!.id);

    // Inner class extends Script Class
    expect(
      cg.getOutgoingEdges(nestedChild!.id).filter((e) => e.kind === 'extends').map((e) => e.target),
    ).toContain(baseEntity!.id);

    // Script Class extends Anonymous Script Resource Path -> both extends and imports edges
    expect(
      cg.getOutgoingEdges(pathChild!.id).filter((e) => e.kind === 'extends').map((e) => e.target),
    ).toContain(anonBaseFile!.id);
    expect(
      cg.getOutgoingEdges(pathChildFile!.id).filter((e) => e.kind === 'imports').map((e) => e.target),
    ).toContain(anonBaseFile!.id);

    // Engine Built-in Class creates no virtual nodes and no false extends edges
    expect(classes.some((n) => n.name === 'Node' || n.name === 'Node2D' || n.name === 'CharacterBody2D')).toBe(false);
    expect(cg.getOutgoingEdges(baseEntity!.id).filter((e) => e.kind === 'extends')).toEqual([]);
    expect(cg.getOutgoingEdges(hero!.id).filter((e) => e.kind === 'extends')).toEqual([]);
    expect(cg.getOutgoingEdges(anonBaseFile!.id).filter((e) => e.kind === 'extends')).toEqual([]);
  });
});
