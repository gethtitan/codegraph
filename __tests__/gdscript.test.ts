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
