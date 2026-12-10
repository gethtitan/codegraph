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
