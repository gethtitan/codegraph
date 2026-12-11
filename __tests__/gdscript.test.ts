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
import { extractFromSource } from '../src/extraction/tree-sitter';
import { grammarFor, highlightLines, isHighlightable } from '../src/ui-server/highlight';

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

describe('GDScript minimal extraction', () => {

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

  it('extracts Signal declarations as property members with signal signature and clean ## docstrings', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/signals.gd'),
      'class_name HealthComponent\n\n' +
        '## Emitted when health changes.\n' +
        'signal health_changed(new_value: int)\n\n' +
        'signal depleted\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const props = cg.getNodesByKind('property');
    const healthChanged = props.find((n) => n.name === 'health_changed');
    expect(healthChanged).toBeDefined();
    expect(healthChanged?.qualifiedName).toBe('HealthComponent::health_changed');
    expect(healthChanged?.signature).toBe('signal health_changed(new_value: int)');
    expect(healthChanged?.docstring).toBe('Emitted when health changes.');

    const depleted = props.find((n) => n.name === 'depleted');
    expect(depleted).toBeDefined();
    expect(depleted?.signature).toBe('signal depleted');
  });

  it('extracts enum declarations and enum_member nodes', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/state_machine.gd'),
      'class_name StateMachine\n\n' +
        'const DEFAULT_MODE := 0\n\n' +
        '## Current lifecycle state of the entity.\n' +
        'enum State { IDLE, ACTIVE }\n\n' +
        'enum Mode { FAST = DEFAULT_MODE, SLOW = 1 }\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const enums = cg.getNodesByKind('enum');
    const stateEnum = enums.find((n) => n.name === 'State');
    expect(stateEnum).toBeDefined();
    expect(stateEnum?.qualifiedName).toBe('StateMachine::State');
    expect(stateEnum?.docstring).toBe('Current lifecycle state of the entity.');

    const modeEnum = enums.find((n) => n.name === 'Mode');
    expect(modeEnum).toBeDefined();

    const members = cg.getNodesByKind('enum_member');
    const memberNames = members.map((m) => m.name);
    expect(memberNames).toContain('IDLE');
    expect(memberNames).toContain('ACTIVE');
    expect(memberNames).toContain('FAST');
    expect(memberNames).toContain('SLOW');
    // Right-hand side identifier in `FAST = DEFAULT_MODE` must NOT become an enum_member.
    expect(memberNames).not.toContain('DEFAULT_MODE');

    const idle = members.find((m) => m.name === 'IDLE');
    expect(idle?.qualifiedName).toBe('StateMachine::State::IDLE');
  });

  it('extracts const, var, @export var, @onready var with type annotations, decorators, and ## doc comments above annotations', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'));
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/entity_members.gd'),
      'class_name EntityMembers\n\n' +
        'const MAX_HEALTH: int = 100\n\n' +
        '## Maximum entity health.\n' +
        '@export var max_health: int = MAX_HEALTH\n\n' +
        '## Cached child node reference.\n' +
        '@onready var sprite_node: Node = get_node_or_null("Sprite2D")\n\n' +
        '## Movement speed.\n' +
        '@export_range(0, 10)\n' +
        '@onready var speed: float = 5.0\n\n' +
        'var current_health: int = MAX_HEALTH\n\n' +
        '## Synchronizes entity state over the network.\n' +
        '@rpc("any_peer")\n' +
        'func sync_state(new_state: int) -> void:\n' +
        '\tcurrent_health = new_state\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const constants = cg.getNodesByKind('constant');
    const maxHealthConst = constants.find((n) => n.name === 'MAX_HEALTH');
    expect(maxHealthConst).toBeDefined();
    expect(maxHealthConst?.qualifiedName).toBe('EntityMembers::MAX_HEALTH');
    expect(maxHealthConst?.signature).toContain(': int');

    const vars = cg.getNodesByKind('variable');
    const maxHealthVar = vars.find((n) => n.name === 'max_health');
    expect(maxHealthVar).toBeDefined();
    expect(maxHealthVar?.signature).toContain(': int');
    expect(maxHealthVar?.decorators).toContain('export');
    expect(maxHealthVar?.docstring).toBe('Maximum entity health.');

    const spriteNode = vars.find((n) => n.name === 'sprite_node');
    expect(spriteNode).toBeDefined();
    expect(spriteNode?.signature).toContain(': Node');
    expect(spriteNode?.decorators).toContain('onready');
    expect(spriteNode?.docstring).toBe('Cached child node reference.');

    const speedVar = vars.find((n) => n.name === 'speed');
    expect(speedVar).toBeDefined();
    expect(speedVar?.signature).toContain(': float');
    expect(speedVar?.decorators).toEqual(expect.arrayContaining(['export_range', 'onready']));
    expect(speedVar?.docstring).toBe('Movement speed.');

    const currentHealth = vars.find((n) => n.name === 'current_health');
    expect(currentHealth).toBeDefined();
    expect(currentHealth?.signature).toContain(': int');

    const syncState = cg.getNodesByKind('method').find((n) => n.name === 'sync_state');
    expect(syncState).toBeDefined();
    expect(syncState?.decorators).toContain('rpc');
    expect(syncState?.docstring).toBe('Synchronizes entity state over the network.');
  });

  it('preserves receiver and method info on attribute calls (obj.method(), self.method()) for downstream resolution', async () => {
    const code =
      'extends Node\n\n' +
      'func _ready() -> void:\n' +
      '\tvar enemy: Enemy = null\n' +
      '\tenemy.take_damage(10)\n' +
      '\tself.setup_arena()\n' +
      '\tBaseEntity.InnerHelper.new()\n\n' +
      'func setup_arena() -> void:\n' +
      '\tpass\n';

    const extracted = extractFromSource('scripts/main.gd', code);
    const callRefs = extracted.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => r.referenceName);

    expect(callRefs).toContain('enemy.take_damage');
    expect(callRefs).toContain('setup_arena');
    expect(callRefs).toContain('BaseEntity.InnerHelper.new');
  });
});

describe('GDScript Resource Path imports and extends resolution', () => {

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
    const mainScene = files.find((n) => n.filePath === 'scenes/main.tscn');
    expect(loaderFile).toBeDefined();
    expect(mainScene).toBeDefined();

    // Non-indexed assets (.svg, .wav) must not be indexed as nodes, and only scenes/main.tscn should be imported.
    expect(files.some((n) => n.filePath.endsWith('.svg') || n.filePath.endsWith('.wav'))).toBe(false);
    expect(cg.getOutgoingEdges(loaderFile!.id).filter((e) => e.kind === 'imports').map((e) => e.target)).toEqual([
      mainScene!.id,
    ]);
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

  it('resolves direct .gd-backed [autoload] singletons in project.godot', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'autoload'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n' +
        '[autoload]\n\n' +
        'EventBus="*res://autoload/event_bus.gd"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/event_bus.gd'),
      'extends Node\n\n' +
        'signal scored(amount: int)\n\n' +
        'func broadcast(event_name: String) -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/player.gd'),
      'extends Node2D\n\n' +
        'func die() -> void:\n' +
        '\tEventBus.broadcast("player_died")\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const dieFn = cg.getNodesByKind('function').find((n) => n.name === 'die');
    const broadcastFn = cg.getNodesByKind('function').find((n) => n.name === 'broadcast');
    expect(dieFn).toBeDefined();
    expect(broadcastFn).toBeDefined();

    const dieCallees = cg
      .getOutgoingEdges(dieFn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => e.target);
    expect(dieCallees).toContain(broadcastFn!.id);
  });

  it('resolves .tscn-backed [autoload] singletons via root node script and skips scenes without a root script', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'autoload'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n' +
        '[autoload]\n\n' +
        'GameManager="*res://autoload/game_manager.tscn"\n' +
        'AudioStub="*res://autoload/audio_stub.tscn"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/game_manager.gd'),
      'class_name GameManagerScript\n' +
        'extends Node\n\n' +
        'func start_game() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/game_manager.tscn'),
      '[gd_scene load_steps=2 format=3 uid="uid://gm_scene"]\n\n' +
        '[ext_resource type="Script" uid="uid://gm_script" path="res://autoload/game_manager.gd" id="1_gm"]\n\n' +
        '[node name="GameManager" type="Node"]\n' +
        'script = ExtResource("1_gm")\n',
    );
    // Scene without a root script (only a child node has a script) must be skipped gracefully.
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/child_only.gd'),
      'extends Node\n\n' +
        'func play_sfx() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/audio_stub.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n' +
        '[ext_resource type="Script" path="res://autoload/child_only.gd" id="1_child"]\n\n' +
        '[node name="AudioStub" type="Node"]\n\n' +
        '[node name="ChildPlayer" type="AudioStreamPlayer" parent="."]\n' +
        'script = ExtResource("1_child")\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/main_menu.gd'),
      'extends Control\n\n' +
        'func _on_play_pressed() -> void:\n' +
        '\tGameManager.start_game()\n' +
        '\tAudioStub.play_sfx()\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const onPlayFn = cg.getNodesByKind('function').find((n) => n.name === '_on_play_pressed');
    const startGameMethod = cg.getNodesByKind('method').find((n) => n.name === 'start_game');
    const playSfxFn = cg.getNodesByKind('function').find((n) => n.name === 'play_sfx');
    expect(onPlayFn).toBeDefined();
    expect(startGameMethod).toBeDefined();
    expect(playSfxFn).toBeDefined();

    const callees = cg
      .getOutgoingEdges(onPlayFn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => e.target);
    expect(callees).toContain(startGameMethod!.id);
    expect(callees).not.toContain(playSfxFn!.id);
  });
});

describe('GDScript global Script Class and typed receiver resolution', () => {

  it('resolves global Script Class names and typed receiver method calls (local, member, param, inherited) while rejecting decoys', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'project.godot'), 'config_version=5\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/base_entity.gd'),
      'class_name BaseEntity\n' +
        'extends Node2D\n\n' +
        'func take_damage(amount: int) -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/enemy.gd'),
      'class_name Enemy\n' +
        'extends BaseEntity\n\n' +
        'static func spawn_count() -> int:\n' +
        '\treturn 1\n\n' +
        'func attack() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/decoy.gd'),
      'class_name Decoy\n' +
        'extends Node2D\n\n' +
        'func take_damage(amount: int) -> void:\n' +
        '\tpass\n\n' +
        'func attack() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/player.gd'),
      'class_name Player\n' +
        'extends Node2D\n\n' +
        'var target: Enemy\n\n' +
        'func strike_param(e: Enemy) -> void:\n' +
        '\te.take_damage(10)\n' +
        '\te.attack()\n\n' +
        'func strike_member() -> void:\n' +
        '\ttarget.take_damage(5)\n\n' +
        'func strike_local() -> void:\n' +
        '\tvar local_enemy: Enemy = Enemy.new()\n' +
        '\tlocal_enemy.attack()\n' +
        '\tEnemy.spawn_count()\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const classes = cg.getNodesByKind('class');
    const methods = cg.getNodesByKind('method');

    const enemyClass = classes.find((n) => n.name === 'Enemy');
    const baseTakeDamage = methods.find((n) => n.qualifiedName === 'BaseEntity::take_damage');
    const enemyAttack = methods.find((n) => n.qualifiedName === 'Enemy::attack');
    const enemySpawnCount = methods.find((n) => n.qualifiedName === 'Enemy::spawn_count');
    const decoyTakeDamage = methods.find((n) => n.qualifiedName === 'Decoy::take_damage');
    const decoyAttack = methods.find((n) => n.qualifiedName === 'Decoy::attack');

    const strikeParam = methods.find((n) => n.qualifiedName === 'Player::strike_param');
    const strikeMember = methods.find((n) => n.qualifiedName === 'Player::strike_member');
    const strikeLocal = methods.find((n) => n.qualifiedName === 'Player::strike_local');

    expect(enemyClass).toBeDefined();
    expect(baseTakeDamage).toBeDefined();
    expect(enemyAttack).toBeDefined();
    expect(enemySpawnCount).toBeDefined();
    expect(decoyTakeDamage).toBeDefined();
    expect(decoyAttack).toBeDefined();
    expect(strikeParam).toBeDefined();
    expect(strikeMember).toBeDefined();
    expect(strikeLocal).toBeDefined();

    // Global Script Class type reference from member variable without preload/import
    const targetVar = cg.getNodesByKind('variable').find((n) => n.name === 'target');
    expect(targetVar).toBeDefined();
    expect(
      cg.getOutgoingEdges(targetVar!.id).filter((e) => e.kind === 'references').map((e) => e.target),
    ).toContain(enemyClass!.id);

    // Typed parameter: e.take_damage() -> BaseEntity::take_damage (inherited) and e.attack() -> Enemy::attack
    const paramCalls = cg.getOutgoingEdges(strikeParam!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(paramCalls).toContain(baseTakeDamage!.id);
    expect(paramCalls).toContain(enemyAttack!.id);
    expect(paramCalls).not.toContain(decoyTakeDamage!.id);
    expect(paramCalls).not.toContain(decoyAttack!.id);

    // Typed class member: target.take_damage() -> BaseEntity::take_damage (inherited), NOT Decoy
    const memberCalls = cg.getOutgoingEdges(strikeMember!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(memberCalls).toContain(baseTakeDamage!.id);
    expect(memberCalls).not.toContain(decoyTakeDamage!.id);

    // Typed local variable + static call on global Script Class
    const localCalls = cg.getOutgoingEdges(strikeLocal!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(localCalls).toContain(enemyAttack!.id);
    expect(localCalls).toContain(enemySpawnCount!.id);
    expect(localCalls).not.toContain(decoyAttack!.id);
  });

  it('resolves inherited members and Anonymous Script typed receivers, and never links missing methods to unique-named decoys', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'project.godot'), 'config_version=5\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/weapon.gd'),
      'class_name Weapon\n' +
        'func swing() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/base_entity.gd'),
      'class_name BaseEntity\n' +
        '@export var weapon: Weapon\n' +
        'func take_damage(amount: int) -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/enemy.gd'),
      'class_name Enemy\n' +
        'extends BaseEntity\n\n' +
        'func swing_weapon() -> void:\n' +
        '\tweapon.swing()\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/decoy.gd'),
      'class_name Decoy\n' +
        'func decoy_only() -> void:\n' +
        '\tpass\n' +
        'func swing() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/anon_caller.gd'),
      'extends Node\n\n' +
        'var target: Enemy\n\n' +
        'func run(e: Enemy) -> void:\n' +
        '\ttarget.take_damage(1)\n' +
        '\ttarget.decoy_only()\n' +
        '\te.decoy_only()\n' +
        '\tEnemy.decoy_only()\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const methods = cg.getNodesByKind('method');
    const weaponSwing = methods.find((n) => n.qualifiedName === 'Weapon::swing');
    const enemySwingWeapon = methods.find((n) => n.qualifiedName === 'Enemy::swing_weapon');
    const baseTakeDamage = methods.find((n) => n.qualifiedName === 'BaseEntity::take_damage');
    const decoyOnly = methods.find((n) => n.qualifiedName === 'Decoy::decoy_only');
    const decoySwing = methods.find((n) => n.qualifiedName === 'Decoy::swing');
    const anonRun = cg.getNodesByKind('function').find((n) => n.name === 'run');

    expect(weaponSwing).toBeDefined();
    expect(enemySwingWeapon).toBeDefined();
    expect(baseTakeDamage).toBeDefined();
    expect(decoyOnly).toBeDefined();
    expect(decoySwing).toBeDefined();
    expect(anonRun).toBeDefined();

    // Inherited member variable: Enemy.swing_weapon() -> weapon.swing() -> Weapon::swing
    const enemyCalls = cg.getOutgoingEdges(enemySwingWeapon!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(enemyCalls).toContain(weaponSwing!.id);
    expect(enemyCalls).not.toContain(decoySwing!.id);

    // Anonymous Script member + param: resolves BaseEntity::take_damage, never Decoy::decoy_only
    const anonCalls = cg.getOutgoingEdges(anonRun!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(anonCalls).toContain(baseTakeDamage!.id);
    expect(anonCalls).not.toContain(decoyOnly!.id);
  });

  it('does not keep earlier receiver segments across chained attribute_call expressions like a.b().c()', () => {
    const code =
      'extends Node\n\n' +
      'func run(a: Node) -> void:\n' +
      '\ta.b().c()\n' +
      '\ta.b().prop.d()\n';

    const extracted = extractFromSource('scripts/chained.gd', code);
    const callNames = extracted.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => r.referenceName);

    expect(callNames).toContain('a.b');
    expect(callNames).toContain('c');
    expect(callNames).toContain('d');
    expect(callNames).not.toContain('a.c');
    expect(callNames).not.toContain('a.d');
    expect(callNames).not.toContain('prop.d');
  });

  it('resolves bare Autoload Singleton references on an Anonymous Script with an inner class to the file node, not the inner class', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'autoload'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n' +
        '[autoload]\n' +
        'EventBus="*res://autoload/event_bus.gd"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/event_bus.gd'),
      'extends Node\n\n' +
        'class Payload:\n' +
        '\tvar code: int = 0\n\n' +
        'func emit_ready() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/consumer.gd'),
      'extends Node\n\n' +
        'var bus: EventBus\n\n' +
        'func _ready() -> void:\n' +
        '\tEventBus.emit_ready()\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const eventBusFile = cg.getNodesByKind('file').find((n) => n.filePath.endsWith('event_bus.gd'));
    const innerPayload = cg.getNodesByKind('class').find((n) => n.name === 'Payload');
    const busVar = cg.getNodesByKind('variable').find((n) => n.name === 'bus');

    expect(eventBusFile).toBeDefined();
    expect(innerPayload).toBeDefined();
    expect(busVar).toBeDefined();

    const busRefs = cg
      .getOutgoingEdges(busVar!.id)
      .filter((e) => e.kind === 'references')
      .map((e) => e.target);
    expect(busRefs).toContain(eventBusFile!.id);
    expect(busRefs).not.toContain(innerPayload!.id);
  });

  it('resolves typed receiver inheritance across extends "res://..." and >10 lines of header docstrings', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'project.godot'), 'config_version=5\n');

    fs.writeFileSync(
      path.join(tmpDir, 'scripts/blade.gd'),
      'class_name Blade\n' +
        'func swing() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/base_entity.gd'),
      'class_name BaseEntity\n' +
        '@export var gear: Blade\n' +
        'func take_damage(amount: int) -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/enemy.gd'),
      'class_name Enemy\n' +
        'extends BaseEntity\n\n' +
        'func roar() -> void:\n' +
        '\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/a_decoy.gd'),
      'class_name ADecoy\n' +
        'func take_damage(amount: int) -> void:\n' +
        '\tpass\n' +
        'func roar() -> void:\n' +
        '\tpass\n' +
        'func swing() -> void:\n' +
        '\tpass\n',
    );
    const headerDoc = Array.from({ length: 12 }, (_, i) => `## Header doc line ${i + 1}`).join('\n') + '\n';
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/boss_enemy.gd'),
      'class_name BossEnemy\n' +
        headerDoc +
        'extends "res://scripts/enemy.gd"\n\n' +
        'func phase_two() -> void:\n' +
        '\tgear.swing()\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/hero.gd'),
      'class_name Hero\n' +
        'extends Node2D\n\n' +
        'var boss: BossEnemy\n\n' +
        'func fight() -> void:\n' +
        '\tboss.take_damage(50)\n' +
        '\tboss.roar()\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const methods = cg.getNodesByKind('method');
    const baseTakeDamage = methods.find((n) => n.qualifiedName === 'BaseEntity::take_damage');
    const enemyRoar = methods.find((n) => n.qualifiedName === 'Enemy::roar');
    const bladeSwing = methods.find((n) => n.qualifiedName === 'Blade::swing');
    const bossPhaseTwo = methods.find((n) => n.qualifiedName === 'BossEnemy::phase_two');
    const heroFight = methods.find((n) => n.qualifiedName === 'Hero::fight');

    expect(baseTakeDamage).toBeDefined();
    expect(enemyRoar).toBeDefined();
    expect(bladeSwing).toBeDefined();
    expect(bossPhaseTwo).toBeDefined();
    expect(heroFight).toBeDefined();

    const heroCalls = cg.getOutgoingEdges(heroFight!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    const decoyTakeDamage = methods.find((n) => n.qualifiedName === 'ADecoy::take_damage');
    const decoyRoar = methods.find((n) => n.qualifiedName === 'ADecoy::roar');
    const decoySwing = methods.find((n) => n.qualifiedName === 'ADecoy::swing');

    expect(heroCalls).toContain(baseTakeDamage!.id);
    expect(heroCalls).toContain(enemyRoar!.id);
    expect(heroCalls).not.toContain(decoyTakeDamage!.id);
    expect(heroCalls).not.toContain(decoyRoar!.id);

    const bossCalls = cg.getOutgoingEdges(bossPhaseTwo!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(bossCalls).toContain(bladeSwing!.id);
    expect(bossCalls).not.toContain(decoySwing!.id);
  });

  it('resolves inherited typed receiver members in Anonymous Scripts and inherited methods on Anonymous Script autoloads', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'autoload'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[autoload]\nEventBus="*res://autoload/event_bus.gd"\ngame_state="*res://autoload/game_state.gd"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/blade.gd'),
      'class_name Blade\nfunc swing() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/decoy.gd'),
      'class_name ADecoy\nfunc swing() -> void:\n\tpass\nfunc broadcast() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/base_bus.gd'),
      'class_name BaseBus\nextends Node\nfunc broadcast() -> void:\n\tpass\n',
    );
    // Anonymous Script autoload extending a Script Class.
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/event_bus.gd'),
      'extends BaseBus\n',
    );
    // Lowercase autoload singleton.
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/game_state.gd'),
      'extends Node\nfunc reset_score() -> void:\n\tpass\n',
    );
    // Anonymous Script base declaring a typed member.
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/anon_base.gd'),
      'extends Node\nvar gear: Blade\n',
    );
    // Anonymous Script child inheriting `gear: Blade`, calling inherited autoload method, and referencing lowercase autoload.
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/anon_child.gd'),
      'extends "res://scripts/anon_base.gd"\n\n' +
        'var state: game_state\n\n' +
        'func act() -> void:\n' +
        '\tgear.swing()\n' +
        '\tEventBus.broadcast()\n' +
        '\tgame_state.reset_score()\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const bladeSwing = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'Blade::swing');
    const decoySwing = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'ADecoy::swing');
    const baseBroadcast = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'BaseBus::broadcast');
    const decoyBroadcast = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'ADecoy::broadcast');
    const resetScore = cg.getNodesByKind('function').find((n) => n.name === 'reset_score');
    const gameStateFile = cg.getNodesByKind('file').find((n) => n.filePath.endsWith('game_state.gd'));
    const actFn = cg.getNodesByKind('function').find((n) => n.name === 'act');
    const stateVar = cg.getNodesByKind('variable').find((n) => n.name === 'state');

    expect(bladeSwing).toBeDefined();
    expect(baseBroadcast).toBeDefined();
    expect(resetScore).toBeDefined();
    expect(gameStateFile).toBeDefined();
    expect(actFn).toBeDefined();
    expect(stateVar).toBeDefined();

    const actCalls = cg.getOutgoingEdges(actFn!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(actCalls).toContain(bladeSwing!.id);
    expect(actCalls).not.toContain(decoySwing!.id);
    expect(actCalls).toContain(baseBroadcast!.id);
    expect(actCalls).not.toContain(decoyBroadcast!.id);
    expect(actCalls).toContain(resetScore!.id);

    const stateRefs = cg.getOutgoingEdges(stateVar!.id).map((e) => e.target);
    expect(stateRefs).toContain(gameStateFile!.id);
  });

  it('invalidates cached project.godot autoload mappings across incremental sync', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-'));
    fs.mkdirSync(path.join(tmpDir, 'autoload'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      'config_version=5\n\n[autoload]\nEventBus="*res://autoload/bus_v1.gd"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/bus_v1.gd'),
      'extends Node\nfunc emit_event() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'autoload/bus_v2.gd'),
      'extends Node\nfunc emit_event() -> void:\n\tpass\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/caller.gd'),
      'extends Node\nfunc trigger() -> void:\n\tEventBus.emit_event()\n',
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const v1Emit = cg.getNodesByKind('function').find((n) => n.filePath.endsWith('bus_v1.gd') && n.name === 'emit_event');
    const v2Emit = cg.getNodesByKind('function').find((n) => n.filePath.endsWith('bus_v2.gd') && n.name === 'emit_event');
    const triggerFn = cg.getNodesByKind('function').find((n) => n.name === 'trigger');
    expect(v1Emit).toBeDefined();
    expect(v2Emit).toBeDefined();
    expect(triggerFn).toBeDefined();

    let calls = cg.getOutgoingEdges(triggerFn!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(calls).toContain(v1Emit!.id);
    expect(calls).not.toContain(v2Emit!.id);

    // Retarget the autoload in project.godot and sync using the same CodeGraph instance.
    const projectGodotPath = path.join(tmpDir, 'project.godot');
    fs.writeFileSync(
      projectGodotPath,
      'config_version=5\n\n[autoload]\nEventBus="*res://autoload/bus_v2.gd"\n',
    );
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(projectGodotPath, bumped, bumped);
    await cg.sync();

    const triggerAfter = cg.getNodesByKind('function').find((n) => n.name === 'trigger');
    calls = cg.getOutgoingEdges(triggerAfter!.id).filter((e) => e.kind === 'calls').map((e) => e.target);
    expect(calls).toContain(v2Emit!.id);
    expect(calls).not.toContain(v1Emit!.id);
  });

  it('reuses the vendored GDScript WASM grammar for codegraph ui syntax highlighting', async () => {
    expect(grammarFor('gdscript')).toBe('gdscript');
    expect(isHighlightable('gdscript')).toBe(true);

    const lines = [
      'class_name Player',
      'extends CharacterBody2D',
      '## Player health',
      '@export var hp: int = 100',
      'func take_damage(amount: int) -> void:',
      '\thp -= amount',
    ];

    const result = await highlightLines(lines, { language: 'gdscript' });
    expect(result.engine).toBe('tree-sitter');
    expect(result.lines.length).toBe(6);
    expect(result.classes.length).toBeGreaterThan(0);
    // At least one classified token should carry a non-plain syntax class.
    const hasStyledToken = result.lines.some((line) => line.some(([, clsIdx]) => clsIdx > 0));
    expect(hasStyledToken).toBe(true);
  });
});
