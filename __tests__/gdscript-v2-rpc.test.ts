/**
 * GDScript v2 Godot 4 RPC call resolution tests (.rpc() / .rpc_id()).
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

describe('Godot 4 RPC call resolution (.rpc / .rpc_id)', () => {
  it('resolves same-file and self-qualified fn.rpc() and fn.rpc_id() calls to func fn', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-rpc-'));
    fs.writeFileSync(path.join(tmpDir, 'project.godot'), '[application]\nconfig/name="RpcTest"\n');
    fs.writeFileSync(
      path.join(tmpDir, 'combat.gd'),
      [
        'extends Node',
        '',
        '@rpc("any_peer")',
        'func deal_damage(amount: int) -> void:',
        '\tpass',
        '',
        '@rpc("authority", "call_local")',
        'func sync_pos(pos: Vector2) -> void:',
        '\tpass',
        '',
        'func attack() -> void:',
        '\tdeal_damage.rpc(10)',
        '\tself.sync_pos.rpc_id(1, Vector2.ZERO)',
        '',
      ].join('\n'),
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const fns = cg.getNodesByKind('function');
    const attack = fns.find((n) => n.name === 'attack');
    const dealDamage = fns.find((n) => n.name === 'deal_damage');
    const syncPos = fns.find((n) => n.name === 'sync_pos');

    expect(attack).toBeDefined();
    expect(dealDamage).toBeDefined();
    expect(syncPos).toBeDefined();

    const callTargets = cg
      .getOutgoingEdges(attack!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => e.target);

    expect(callTargets).toContain(dealDamage!.id);
    expect(callTargets).toContain(syncPos!.id);
  });

  it('resolves receiver-qualified obj.fn.rpc() and Autoload.fn.rpc_id() without linking to decoy rpc/fn symbols', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gdscript-rpc-recv-'));
    fs.writeFileSync(
      path.join(tmpDir, 'project.godot'),
      '[application]\nconfig/name="RpcRecvTest"\n\n[autoload]\nNetBus="*res://net_bus.gd"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'net_bus.gd'),
      [
        'extends Node',
        '',
        '@rpc("any_peer")',
        'func broadcast_state(state: int) -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'player.gd'),
      [
        'class_name Player',
        'extends Node2D',
        '',
        '@rpc("authority")',
        'func heal(amount: int) -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'decoy.gd'),
      [
        'class_name Decoy',
        'extends Node',
        '',
        'func heal(amount: int) -> void:',
        '\tpass',
        '',
        'func rpc() -> void:',
        '\tpass',
        '',
        'func rpc_id(_peer: int) -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'main.gd'),
      [
        'extends Node',
        '',
        'func run(player: Player) -> void:',
        '\tplayer.heal.rpc(25)',
        '\tNetBus.broadcast_state.rpc_id(1, 42)',
        '',
      ].join('\n'),
    );

    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const runFn = cg.getNodesByKind('function').find((n) => n.name === 'run');
    const playerHeal = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'Player::heal');
    const decoyHeal = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'Decoy::heal');
    const decoyRpc = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'Decoy::rpc');
    const decoyRpcId = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'Decoy::rpc_id');
    const busBroadcast = cg.getNodesByKind('function').find((n) => n.name === 'broadcast_state');

    expect(runFn).toBeDefined();
    expect(playerHeal).toBeDefined();
    expect(decoyHeal).toBeDefined();
    expect(decoyRpc).toBeDefined();
    expect(decoyRpcId).toBeDefined();
    expect(busBroadcast).toBeDefined();

    const callTargets = cg
      .getOutgoingEdges(runFn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => e.target);

    expect(callTargets).toContain(playerHeal!.id);
    expect(callTargets).toContain(busBroadcast!.id);
    expect(callTargets).not.toContain(decoyHeal!.id);
    expect(callTargets).not.toContain(decoyRpc!.id);
    expect(callTargets).not.toContain(decoyRpcId!.id);
  });
});
