/**
 * End-to-end incremental `sync()` tests for GDScript v2:
 * verifies that modifying, adding, or removing `.tscn`, `.tres`, `.gd`, or
 * `project.godot` files properly invalidates cached scene, resource, autoload,
 * and synthesized signal state so `sync()` matches a fresh index.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

type Files = Record<string, string>;

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdv2-sync-'));
  roots.push(root);
  return root;
}

function writeFiles(root: string, files: Files): void {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
  }
}

function deleteFiles(root: string, rels: string[]): void {
  for (const rel of rels) {
    fs.rmSync(path.join(root, rel), { force: true });
  }
}

async function initGraph(root: string): Promise<CodeGraph> {
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

/**
 * Canonical snapshot of all nodes and edges in the graph by natural keys
 * (kind + filePath + qualifiedName + startLine), independent of DB row IDs.
 */
function graphSnapshot(graph: CodeGraph): { nodes: string[]; edges: string[] } {
  const allNodes = graph.getFiles().flatMap((f) => graph.getNodesInFile(f.path));
  const keyOf = new Map<string, string>(
    allNodes.map((n) => [n.id, `${n.kind} ${n.filePath}:${n.qualifiedName}:${n.startLine}`])
  );
  const nodes = [...keyOf.values()].sort();
  const edges = graph
    .getOutgoingEdgesFrom([...keyOf.keys()])
    .map((e) => {
      const src = keyOf.get(e.source) ?? e.source;
      const tgt = keyOf.get(e.target) ?? e.target;
      const heur = e.metadata?.heuristic ? ' [heuristic]' : '';
      return `${e.kind} ${src} -> ${tgt} @${e.line ?? 0}${heur}`;
    })
    .sort();
  return { nodes, edges };
}

async function syncAndCompare(
  initial: Files,
  updates: Files,
  removals: string[] = []
): Promise<{ synced: { nodes: string[]; edges: string[] }; fresh: { nodes: string[]; edges: string[] } }> {
  const syncRoot = tempRoot();
  writeFiles(syncRoot, initial);
  const syncGraph = await initGraph(syncRoot);

  writeFiles(syncRoot, updates);
  deleteFiles(syncRoot, removals);
  await syncGraph.sync();

  const finalFiles: Files = { ...initial, ...updates };
  for (const rel of removals) delete finalFiles[rel];
  const freshRoot = tempRoot();
  writeFiles(freshRoot, finalFiles);
  const freshGraph = await initGraph(freshRoot);

  return {
    synced: graphSnapshot(syncGraph),
    fresh: graphSnapshot(freshGraph),
  };
}

describe('GDScript v2 incremental sync()', () => {
  it('refreshes Scene Connection and bridged Signal edges when a child .tscn root script changes without editing parent .tscn', async () => {
    const { synced, fresh } = await syncAndCompare(
      {
        'project.godot': '[application]\nconfig/name="SyncScene"\n',
        'scripts/emitter.gd': [
          'extends Node',
          'signal triggered(amount: int)',
          'func fire() -> void:',
          '\ttriggered.emit(1)',
          '',
        ].join('\n'),
        'scripts/old_handler.gd': [
          'extends Node',
          'func _on_triggered(_amount: int) -> void:',
          '\tpass',
          '',
        ].join('\n'),
        'scripts/new_handler.gd': [
          'extends Node',
          'func _on_triggered(_amount: int) -> void:',
          '\tpass',
          '',
        ].join('\n'),
        'scenes/child.tscn': [
          '[gd_scene load_steps=2 format=3]',
          '[ext_resource type="Script" path="res://scripts/old_handler.gd" id="1"]',
          '[node name="Child" type="Node"]',
          'script = ExtResource("1")',
          '',
        ].join('\n'),
        'scenes/parent.tscn': [
          '[gd_scene load_steps=3 format=3]',
          '[ext_resource type="Script" path="res://scripts/emitter.gd" id="1"]',
          '[ext_resource type="PackedScene" path="res://scenes/child.tscn" id="2"]',
          '[node name="Parent" type="Node"]',
          'script = ExtResource("1")',
          '[node name="Child" parent="." instance=ExtResource("2")]',
          '[connection signal="triggered" from="." to="Child" method="_on_triggered"]',
          '',
        ].join('\n'),
      },
      {
        'scenes/child.tscn': [
          '[gd_scene load_steps=2 format=3]',
          '[ext_resource type="Script" path="res://scripts/new_handler.gd" id="1"]',
          '[node name="Child" type="Node"]',
          'script = ExtResource("1")',
          '',
        ].join('\n'),
      }
    );

    expect(synced.edges.some((e) => e.includes('calls') && e.includes('new_handler.gd:_on_triggered'))).toBe(true);
    expect(synced.edges.some((e) => e.includes('calls') && e.includes('old_handler.gd:_on_triggered'))).toBe(false);
    expect(synced).toEqual(fresh);
  }, 60_000);

  it('adds and removes .tscn Scene File nodes, instantiates edges, and Scene Connection edges on sync()', async () => {
    const base: Files = {
      'project.godot': '[application]\nconfig/name="SyncAddRemoveScene"\n',
      'scripts/player.gd': [
        'extends Node',
        'signal died',
        'func die() -> void:',
        '\tdied.emit()',
        '',
      ].join('\n'),
      'scripts/hud.gd': [
        'extends Control',
        'func _on_player_died() -> void:',
        '\tpass',
        '',
      ].join('\n'),
      'scenes/hud.tscn': [
        '[gd_scene load_steps=2 format=3]',
        '[ext_resource type="Script" path="res://scripts/hud.gd" id="1"]',
        '[node name="Hud" type="Control"]',
        'script = ExtResource("1")',
        '',
      ].join('\n'),
    };

    const levelTscn = [
      '[gd_scene load_steps=3 format=3]',
      '[ext_resource type="Script" path="res://scripts/player.gd" id="1"]',
      '[ext_resource type="PackedScene" path="res://scenes/hud.tscn" id="2"]',
      '[node name="Level" type="Node"]',
      '[node name="Player" type="Node" parent="."]',
      'script = ExtResource("1")',
      '[node name="Hud" parent="." instance=ExtResource("2")]',
      '[connection signal="died" from="Player" to="Hud" method="_on_player_died"]',
      '',
    ].join('\n');

    const root = tempRoot();
    writeFiles(root, base);
    const cg = await initGraph(root);

    // 1. Add level.tscn
    writeFiles(root, { 'scenes/level.tscn': levelTscn });
    await cg.sync();

    let snap = graphSnapshot(cg);
    expect(snap.nodes.some((n) => n.includes('file scenes/level.tscn'))).toBe(true);
    expect(snap.edges.some((e) => e.includes('instantiates') && e.includes('scenes/level.tscn') && e.includes('scenes/hud.tscn'))).toBe(true);
    expect(snap.edges.some((e) => e.includes('calls') && e.includes('player.gd:die') && e.includes('hud.gd:_on_player_died'))).toBe(true);

    // 2. Remove level.tscn
    deleteFiles(root, ['scenes/level.tscn']);
    await cg.sync();

    snap = graphSnapshot(cg);
    expect(snap.nodes.some((n) => n.includes('scenes/level.tscn'))).toBe(false);
    expect(snap.edges.some((e) => e.includes('scenes/level.tscn'))).toBe(false);
    expect(snap.edges.some((e) => e.includes('calls') && e.includes('hud.gd:_on_player_died'))).toBe(false);
  }, 60_000);

  it('transitions a .tres file between pure engine asset and script-backed Custom Resource on sync()', async () => {
    const base: Files = {
      'project.godot': '[application]\nconfig/name="SyncTres"\n',
      'scripts/item_data.gd': [
        'class_name ItemData',
        'extends Resource',
        '@export var title: String = ""',
        '',
      ].join('\n'),
      'scripts/loader.gd': [
        'extends Node',
        'const SWORD := preload("res://data/sword.tres")',
        '',
      ].join('\n'),
      'data/sword.tres': [
        '[gd_resource type="StyleBoxFlat" format=3]',
        '[resource]',
        'bg_color = Color(0.2, 0.2, 0.2, 1)',
        '',
      ].join('\n'),
    };

    const customTres = [
      '[gd_resource type="Resource" script_class="ItemData" load_steps=2 format=3]',
      '[ext_resource type="Script" path="res://scripts/item_data.gd" id="1"]',
      '[resource]',
      'script = ExtResource("1")',
      'title = "Iron Sword"',
      '',
    ].join('\n');

    const root = tempRoot();
    writeFiles(root, base);
    const cg = await initGraph(root);

    // Initially pure engine asset: data/sword.tres should NOT be indexed.
    let snap = graphSnapshot(cg);
    expect(snap.nodes.some((n) => n.includes('data/sword.tres'))).toBe(false);

    // Transition to Custom Resource
    writeFiles(root, { 'data/sword.tres': customTres });
    await cg.sync();

    const freshRoot1 = tempRoot();
    writeFiles(freshRoot1, { ...base, 'data/sword.tres': customTres });
    const fresh1 = await initGraph(freshRoot1);

    snap = graphSnapshot(cg);
    expect(snap.nodes.some((n) => n.includes('file data/sword.tres'))).toBe(true);
    expect(snap.edges.some((e) => e.includes('data/sword.tres') && e.includes('scripts/item_data.gd'))).toBe(true);
    expect(snap.edges.some((e) => e.includes('imports') && e.includes('scripts/loader.gd') && e.includes('data/sword.tres'))).toBe(true);
    expect(snap).toEqual(graphSnapshot(fresh1));

    // Transition back to pure engine asset
    writeFiles(root, { 'data/sword.tres': base['data/sword.tres']! });
    await cg.sync();

    const freshRoot2 = tempRoot();
    writeFiles(freshRoot2, base);
    const fresh2 = await initGraph(freshRoot2);

    snap = graphSnapshot(cg);
    expect(snap.nodes.some((n) => n.includes('data/sword.tres'))).toBe(false);
    expect(snap.edges.some((e) => e.includes('data/sword.tres'))).toBe(false);
    expect(snap).toEqual(graphSnapshot(fresh2));
  }, 60_000);

  it('refreshes synthesized Signal and Autoload edges when project.godot or .gd scripts are added, edited, or removed', async () => {
    const { synced, fresh } = await syncAndCompare(
      {
        'project.godot': '[application]\nconfig/name="SyncSig"\n[autoload]\nBus="*res://autoload/bus_a.gd"\n',
        'autoload/bus_a.gd': [
          'extends Node',
          'signal ping',
          '',
        ].join('\n'),
        'autoload/bus_b.gd': [
          'extends Node',
          'signal ping',
          '',
        ].join('\n'),
        'scripts/sender.gd': [
          'extends Node',
          'func send() -> void:',
          '\tBus.ping.emit()',
          '',
        ].join('\n'),
        'scripts/old_listener.gd': [
          'extends Node',
          'func _ready() -> void:',
          '\tBus.ping.connect(_on_ping)',
          'func _on_ping() -> void:',
          '\tpass',
          '',
        ].join('\n'),
      },
      {
        'project.godot': '[application]\nconfig/name="SyncSig"\n[autoload]\nBus="*res://autoload/bus_b.gd"\n',
        'scripts/new_listener.gd': [
          'extends Node',
          'func _ready() -> void:',
          '\tBus.ping.connect(_on_ping_b)',
          'func _on_ping_b() -> void:',
          '\tpass',
          '',
        ].join('\n'),
      },
      ['scripts/old_listener.gd']
    );

    expect(synced.edges.some((e) => e.includes('calls') && e.includes('sender.gd:send') && e.includes('new_listener.gd:_on_ping_b'))).toBe(true);
    expect(synced.edges.some((e) => e.includes('old_listener.gd'))).toBe(false);
    expect(synced).toEqual(fresh);
  }, 60_000);

  it('refreshes Scene Connection edges when a handler method is added to a handler-only .gd script during sync()', async () => {
    const { synced, fresh } = await syncAndCompare(
      {
        'project.godot': '[application]\nconfig/name="SyncHandlerOnly"\n',
        'scripts/ui.gd': [
          '# handler script initially missing _on_button_pressed',
          '',
        ].join('\n'),
        'scenes/menu.tscn': [
          '[gd_scene load_steps=2 format=3]',
          '[ext_resource type="Script" path="res://scripts/ui.gd" id="1_ui"]',
          '[node name="Menu" type="Control"]',
          'script = ExtResource("1_ui")',
          '[node name="PlayButton" type="Button" parent="."]',
          '[connection signal="pressed" from="PlayButton" to="." method="_on_button_pressed"]',
          '',
        ].join('\n'),
      },
      {
        'scripts/ui.gd': [
          'func _on_button_pressed() -> void:',
          '\tpass',
          '',
        ].join('\n'),
      }
    );

    expect(
      synced.edges.some(
        (e) => e.includes('calls') && e.includes('menu.tscn') && e.includes('ui.gd:_on_button_pressed')
      )
    ).toBe(true);
    expect(synced).toEqual(fresh);
  }, 60_000);
});
