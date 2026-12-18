import { describe, it, expect } from 'vitest';
import { GameServer } from '../server';
import { MOB_TYPES } from './manager';

describe('no-monsters build', () => {
  const server = new GameServer({ seed: 7n, chunkGenBudget: 100, devTerrain: true, randomSeed: 1n, monsters: false });

  const categories = Object.keys(MOB_TYPES).map((t) => {
    const C = MOB_TYPES[t]!;
    return [t, new C(-1, server).category] as const;
  });

  it('never creates a monster-category mob, from any source', () => {
    const monsters = categories.filter(([, c]) => c === 'monster').map(([t]) => t);
    expect(monsters).toEqual(expect.arrayContaining(['zombie', 'skeleton', 'creeper', 'spider', 'enderman', 'slime', 'phantom', 'witch', 'pillager', 'vindicator', 'ender_dragon']));
    for (const t of monsters) {
      for (const reason of ['natural', 'spawner', 'command', 'conversion', 'chunk_generation'] as const) expect(server.mobs.spawn(t, 0, 70, 0, reason)).toBeNull();
    }
    expect(server.mobs.load(monsters.map((type) => ({ type }) as never))).toEqual([]);
    expect(server.mobs.mobs().some((m) => m.category === 'monster')).toBe(false);
  });

  it('still creates every non-monster mob (villagers, golems, traders, animals…)', () => {
    for (const [t, c] of categories) {
      if (c === 'monster') continue;
      expect(server.mobs.spawn(t, 0, 70, 0, 'command'), t).not.toBeNull();
    }
    for (const t of ['villager', 'wandering_trader', 'iron_golem', 'snow_golem', 'cow', 'wolf', 'horse', 'cat']) expect(categories.find(([n]) => n === t)?.[1]).not.toBe('monster');
  });
});
