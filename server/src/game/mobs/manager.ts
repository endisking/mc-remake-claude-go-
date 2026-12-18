/**
 * Mob glue for the GameServer: spawning (natural + chunk generation, vanilla NaturalSpawner
 * 1.17.1), despawning, melee between mobs and players, player interactions, arrows, explosions,
 * death loot/XP and the network sync of mob state.
 */
import { AABB, noCollision } from '@shared/entity/aabb';
import { blockOf, blockNameOf, getProp } from '@shared/world/blockstate';
import { FLUID, FULL_COLLISION, LIGHT_EMIT } from '@shared/world/blockinfo';
import { collisionBoxes } from '@shared/world/shapes';
import { raycastBlocks } from '@shared/world/raycast';
import { isDay, skyDarkenLevel } from '@shared/world/daylight';
import { BIOMES, ENTITIES_BY_NAME } from '@shared/data';
import { WORLDGEN } from '@shared/worldgen/features/data';
import { blockDrops } from '@shared/game/loot';
import { mobLoot } from '@shared/game/mobloot';
import { computeAttack } from '@shared/game/combat';
import { Difficulty, EXHAUSTION } from '@shared/game/food';
import { itemName, maxStackSize, type ItemStack } from '@shared/item/stack';
import { ITEMS_BY_ID } from '@shared/data';
import { DYE_COLORS, MOB_FLAG } from '@shared/entity/mobdata';
import type { Chunk } from '@shared/world/chunk';
import type { JavaRandom } from '@shared/util/random';
import { ItemEntity, ExperienceOrb, type ServerEntity } from '../entity';
import type { ServerPlayer } from '../player';
import type { GameServer } from '../server';
import { DAMAGE, type DamageSource } from '../survival';
import { Mob, isMob, targetEye, type Target, type MobCategory } from './mob';
import { Zombie, Husk, Drowned, Skeleton, Stray, Creeper, Spider, Monster, ZombieVillager, CaveSpider } from './monsters';
import { Pig, Cow, Sheep, Chicken, Animal, Mooshroom } from './animals';
import { Arrow, Pickup } from '../arrow';
import { explode } from '../explosion';
import { hurtEnemyCost } from '@shared/game/items';
import { damageBonus, mobTypeOf, entityEnchLevel } from '@shared/game/enchantments';
import { attackExtras, thorns } from '../enchanthooks';
import { Slime, isSlimeChunk, moonBrightness } from './slime';
import { Enderman } from './enderman';
import { Bat, Squid, Cod, Salmon } from './ambient';
import { saveMob, applyMobSave, type MobSave } from './persist';
import { commandHooks } from '../commands/hooks';
import { MobSpawners } from './spawners';
import { Wolf } from './wolf';
import { Phantom, PhantomSpawner } from './phantom';
import { EndCrystal, EnderDragon, DragonFireball } from './dragon';
import { itemForBlock } from '@shared/game/loot';
import { PROFESSIONS as PROFESSION_IDS, VILLAGER_TYPES, villagerTypeForBiome } from '@shared/game/trades';
import { Villager, WanderingTrader, AbstractVillager } from './villager';
import { IronGolem, SnowGolem } from './golems';
import { Witch } from './witch';
import { Pillager, Vindicator } from './illagers';
import { Rabbit, PolarBear, Ocelot, Cat, Turtle } from './creatures';
import { Horse, Donkey, Mule, AbstractHorse, AbstractChestedHorse } from './horse';

type MobCtor = new (id: number, s: GameServer) => Mob;
export const MOB_TYPES: Record<string, MobCtor> = {
  zombie: Zombie, husk: Husk, drowned: Drowned, zombie_villager: ZombieVillager, cave_spider: CaveSpider, skeleton: Skeleton, stray: Stray, creeper: Creeper, spider: Spider,
  pig: Pig, cow: Cow, sheep: Sheep, chicken: Chicken, wolf: Wolf, mooshroom: Mooshroom, phantom: Phantom, end_crystal: EndCrystal, ender_dragon: EnderDragon, dragon_fireball: DragonFireball, slime: Slime, enderman: Enderman, bat: Bat, squid: Squid, cod: Cod, salmon: Salmon,
  villager: Villager, wandering_trader: WanderingTrader, iron_golem: IronGolem, snow_golem: SnowGolem,
  horse: Horse, donkey: Donkey, mule: Mule, witch: Witch,
  rabbit: Rabbit, polar_bear: PolarBear, ocelot: Ocelot, cat: Cat, turtle: Turtle,
  pillager: Pillager, vindicator: Vindicator,
};

/** MobCategory caps (1.17.1) and the categories we spawn. */
export const MOB_CAPS: Partial<Record<MobCategory, number>> = { monster: 70, creature: 10, ambient: 15, water_creature: 5, water_ambient: 20 };
const SPAWN_CATEGORIES: MobCategory[] = ['monster', 'creature', 'ambient', 'water_creature', 'water_ambient'];
/** NaturalSpawner.MAGIC_NUMBER: 17×17 chunks */
const MAGIC_NUMBER = 289;

/**
 * "No monsters" build: monster-category mobs are never created — not by natural spawning,
 * spawner blocks, structures, phantoms, conversions, /summon or old saves. Only mobs whose
 * MobCategory is 'monster' are affected. A server can still opt back in with opts.monsters
 * (the test setup does, so the monster AI tests keep running).
 */
export const MONSTER_SETTINGS = { enabledByDefault: false };

export type SpawnReason = 'natural' | 'chunk_generation' | 'breeding' | 'command' | 'spawner' | 'conversion';

export class MobManager {
  /** natural and chunk-generation spawning enabled for this server (null = from the server options) */
  spawningOverride: boolean | null = null;
  /** opens the trading screen for a player (set by the merchant container glue) */
  openMerchant: ((p: ServerPlayer, v: AbstractVillager) => void) | null = null;

  /** monster spawner blocks */
  readonly spawners: MobSpawners;
  /** phantoms over sleepless players */
  readonly phantoms: PhantomSpawner;

  constructor(private readonly s: GameServer) {
    this.openMerchant = (p, v) => s.containers.openMerchant(p, v);
    this.spawners = new MobSpawners(s);
    this.phantoms = new PhantomSpawner(s);
  }

  /** Level.getSkyDarken */
  skyDarken(): number {
    const s = this.s;
    return skyDarkenLevel(s.dayTime, s.rainLevel, s.thunderLevel * s.rainLevel);
  }

  get naturalSpawning(): boolean {
    const o = this.s.opts;
    return this.spawningOverride ?? o.spawnMobs ?? !(o.devTerrain || o.scene);
  }

  /** Whether monster-category mobs may exist in this world. */
  get monstersEnabled(): boolean {
    return this.s.opts.monsters ?? MONSTER_SETTINGS.enabledByDefault;
  }

  get mobGriefing(): boolean {
    return this.s.gameRules.mobGriefing;
  }
  get doMobLoot(): boolean {
    return this.s.gameRules.doMobLoot;
  }
  get doMobSpawning(): boolean {
    return this.s.gameRules.doMobSpawning;
  }

  /** LightningBolt hitting mobs (Entity.thunderHit; creepers become charged). */
  thunderHit(x: number, y: number, z: number): void {
    for (const m of this.nearbyMobs(x, z, 3.3)) {
      if (m.dead || Math.abs(m.x - x) > 3.3 || Math.abs(m.z - z) > 3.3 || m.y + m.height < y - 3 || m.y > y + 9) continue;
      m.remainingFireTicks++;
      if (m.remainingFireTicks === 0) m.setSecondsOnFire(8);
      if (m instanceof Creeper && !m.powered) {
        m.powered = true;
        m.flagsDirty = true;
      }
      m.hurt(DAMAGE.lightningBolt, 5);
    }
  }

  // ------------------------------------------------------------------ queries
  mobs(): Mob[] {
    const out: Mob[] = [];
    for (const e of this.s.entities.values()) if (e instanceof Mob && !e.removed) out.push(e);
    return out;
  }

  /** 16×16 column buckets of mobs, rebuilt once per tick (and lazily after spawns). */
  private index = new Map<number, Mob[]>();
  private indexTick = -1;
  private indexSize = -1;

  private rebuildIndex(): void {
    this.index.clear();
    for (const e of this.s.entities.values()) {
      if (!(e instanceof Mob) || e.removed) continue;
      const k = (Math.floor(e.x) >> 4) * 65536 + (Math.floor(e.z) >> 4);
      let b = this.index.get(k);
      if (!b) this.index.set(k, (b = []));
      b.push(e);
    }
    this.indexTick = this.s.gameTime;
    this.indexSize = this.s.entities.size;
  }

  nearbyMobs(x: number, z: number, r: number): Mob[] {
    if (this.indexTick !== this.s.gameTime || this.indexSize !== this.s.entities.size) this.rebuildIndex();
    const out: Mob[] = [];
    const R = r + 2;
    const cx0 = Math.floor(x - R) >> 4, cx1 = Math.floor(x + R) >> 4, cz0 = Math.floor(z - R) >> 4, cz1 = Math.floor(z + R) >> 4;
    for (let cx = cx0; cx <= cx1; cx++)
      for (let cz = cz0; cz <= cz1; cz++) {
        const b = this.index.get(cx * 65536 + cz);
        if (!b) continue;
        for (const e of b) if (!e.removed && Math.abs(e.x - x) <= R && Math.abs(e.z - z) <= R) out.push(e);
      }
    return out;
  }

  nearestPlayer(x: number, y: number, z: number, range: number, pred: (p: ServerPlayer) => boolean): ServerPlayer | null {
    let best: ServerPlayer | null = null, bd = range < 0 ? Infinity : range * range;
    for (const p of this.s.players) {
      if (p.living.dead || !pred(p)) continue;
      const d = (p.x - x) ** 2 + (p.y - y) ** 2 + (p.z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  /** ServerPlayer.startSleepInBed: a hostile monster's box within (±8, ±5, ±8) of the bed. */
  monstersNear(x: number, y: number, z: number): boolean {
    const box = new AABB(x - 8, y - 5, z - 8, x + 8, y + 5, z + 8);
    return this.nearbyMobs(x, z, 10).some((m) => m instanceof Monster && !m.dead && m.bb().intersects(box));
  }

  /** Player.lastHurtByMob / lastHurtMob (wolves defend their owner and join its fights). */
  private readonly combatMemory = new WeakMap<ServerPlayer, { hurtBy: { mob: Mob; time: number } | null; hurt: { mob: Mob; time: number } | null }>();
  private combat(p: ServerPlayer) {
    let c = this.combatMemory.get(p);
    if (!c) this.combatMemory.set(p, (c = { hurtBy: null, hurt: null }));
    return c;
  }
  noteOwnerHurtBy(p: ServerPlayer, m: Mob): void {
    this.combat(p).hurtBy = { mob: m, time: this.s.gameTime };
  }
  /** the mob that hurt this player within the last 5 s */
  ownerHurtBy(p: ServerPlayer): { mob: Mob; time: number } | null {
    const c = this.combat(p).hurtBy;
    return c && this.s.gameTime - c.time <= 100 && !c.mob.dead ? c : null;
  }
  /** the mob this player last hurt */
  ownerHurt(p: ServerPlayer): { mob: Mob; time: number } | null {
    const c = this.combat(p).hurt;
    return c && !c.mob.dead ? c : null;
  }

  isDay(): boolean {
    const s = this.s;
    return isDay(s.dayTime, s.rainLevel, s.thunderLevel * s.rainLevel);
  }

  displayName(m: Mob): string {
    return ENTITIES_BY_NAME.get(m.type)?.displayName ?? m.type;
  }

  // ------------------------------------------------------------------ spawning
  /** Create and add a mob (EntityType.spawn + finalizeSpawn). */
  spawn(type: string, x: number, y: number, z: number, reason: SpawnReason = 'command', groupIndex = 0): Mob | null {
    const C = MOB_TYPES[type];
    if (!C) return null;
    // the column index is rebuilt lazily; a spawn must invalidate it even if the entity count matches
    this.indexTick = -1;
    const m = new C(this.s.allocateEntityId(), this.s);
    if (m.category === 'monster' && !this.monstersEnabled) return null;
    m.x = x;
    m.y = y;
    m.z = z;
    m.yaw = m.rng.nextFloat() * 360;
    m.yHeadRot = m.yBodyRot = m.yaw;
    m.init();
    if (reason !== 'breeding' && reason !== 'conversion') {
      if (m instanceof Zombie || m instanceof Skeleton || m instanceof Slime || m instanceof Phantom || m instanceof Pillager || m instanceof Vindicator) m.finalizeSpawn();
      else if (m instanceof Animal) m.finalizeSpawn(groupIndex);
      // VillagerType.byBiome: villagers and zombie villagers dress for the biome they spawn in
      if (m instanceof Villager || m instanceof ZombieVillager) {
        const t = villagerTypeForBiome(BIOMES[this.s.world.getBiome(Math.floor(x), Math.floor(y), Math.floor(z))]?.name ?? 'plains');
        if (m instanceof Villager) m.villagerType = t;
        else if (m.villagerData) m.villagerData.type = t;
      }
    }
    this.s.spawnEntity(m);
    return m;
  }

  /** Save data of every living mob (optionally only those inside a chunk). */
  save(cx?: number, cz?: number): MobSave[] {
    return this.mobs().filter((m) => !m.dead && (cx === undefined || ((Math.floor(m.x) >> 4) === cx && (Math.floor(m.z) >> 4) === cz))).map(saveMob);
  }

  /** Chunks whose last saved record contained mobs (they must be rewritten even when the mobs left). */
  private readonly savedWithMobs = new Set<number>();

  private hasMobsIn(cx: number, cz: number): boolean {
    return this.nearbyMobs(cx * 16 + 8, cz * 16 + 8, 8).some((m) => !m.dead && !m.removed && Math.floor(m.x) >> 4 === cx && Math.floor(m.z) >> 4 === cz);
  }

  /** Whether a chunk's record must be rewritten because of mobs (present now or in the last save). */
  chunkNeedsSave(cx: number, cz: number): boolean {
    return this.savedWithMobs.has(cx * 65536 + cz) || this.hasMobsIn(cx, cz);
  }

  /** Remember whether a chunk's newest record holds mobs. */
  noteSaved(cx: number, cz: number, count: number): void {
    if (count > 0) this.savedWithMobs.add(cx * 65536 + cz);
    else this.savedWithMobs.delete(cx * 65536 + cz);
  }

  /** A chunk is unloading: save its mobs and take them out of the world (they return with the chunk). */
  unloadChunk(cx: number, cz: number): MobSave[] {
    const out: MobSave[] = [];
    for (const m of this.nearbyMobs(cx * 16 + 8, cz * 16 + 8, 8)) {
      if (m.dead || m.removed || Math.floor(m.x) >> 4 !== cx || Math.floor(m.z) >> 4 !== cz) continue;
      out.push(saveMob(m));
      m.removed = true;
    }
    return out;
  }

  /** Recreate saved mobs (no spawn randomisation). */
  load(list: MobSave[]): Mob[] {
    const out: Mob[] = [];
    for (const o of list) {
      const C = MOB_TYPES[o.type];
      if (!C) continue;
      const m = new C(this.s.allocateEntityId(), this.s);
      // monsters from saves made before this build are dropped
      if (m.category === 'monster' && !this.monstersEnabled) continue;
      m.init();
      applyMobSave(m, o);
      if (m instanceof Skeleton) m.reassessWeaponGoal();
      this.s.spawnEntity(m);
      out.push(m);
    }
    return out;
  }

  /** ServerChunkCache.tickChunks → NaturalSpawner.spawnForChunk for every spawning chunk. */
  tick(): void {
    const s = this.s;
    // Mob.checkDespawn every tick
    for (const m of this.mobs()) this.checkDespawn(m);
    this.spawners.tick();
    if (!this.doMobSpawning || !this.naturalSpawning || s.players.length === 0) return;
    if (this.monstersEnabled) this.phantoms.tick();
    const spawnEnemies = s.difficulty !== Difficulty.Peaceful;
    const spawnPersistent = s.gameTime % 400 === 0;
    const sim = s.simulationDistanceFor();
    const spawnable = new Set<number>();
    const ticking: [number, number][] = [];
    const seen = new Set<number>();
    for (const p of s.players) {
      if (p.gameMode === 3) continue;
      const pcx = Math.floor(p.x) >> 4, pcz = Math.floor(p.z) >> 4;
      for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++) spawnable.add((pcx + dx) * 65536 + (pcz + dz));
      for (let dx = -sim; dx <= sim; dx++)
        for (let dz = -sim; dz <= sim; dz++) {
          const cx = pcx + dx, cz = pcz + dz;
          const k = cx * 65536 + cz;
          if (seen.has(k)) continue;
          seen.add(k);
          if (!s.world.getChunk(cx, cz)) continue;
          // noPlayersCloseForSpawning: a player within 128 blocks of the chunk centre
          if ((cx * 16 + 8 - p.x) ** 2 + (cz * 16 + 8 - p.z) ** 2 >= 16384) continue;
          ticking.push([cx, cz]);
        }
    }
    const counts: Partial<Record<MobCategory, number>> = {};
    for (const m of this.mobs()) {
      if (m.persistenceRequired) continue;
      if (!spawnable.has((Math.floor(m.x) >> 4) * 65536 + (Math.floor(m.z) >> 4))) continue;
      counts[m.category] = (counts[m.category] ?? 0) + 1;
    }
    const r = s.rand;
    // Collections.shuffle
    for (let i = ticking.length - 1; i > 0; i--) {
      const j = r.nextInt(i + 1);
      [ticking[i], ticking[j]] = [ticking[j]!, ticking[i]!];
    }
    for (const [cx, cz] of ticking) {
      for (const cat of SPAWN_CATEGORIES) {
        const friendly = cat !== 'monster';
        if (!friendly && !this.monstersEnabled) continue;
        const persistent = cat === 'creature';
        if (!friendly && !spawnEnemies) continue;
        if (persistent && !spawnPersistent) continue;
        const cap = Math.floor((MOB_CAPS[cat]! * spawnable.size) / MAGIC_NUMBER);
        if ((counts[cat] ?? 0) >= cap) continue;
        const n = this.spawnCategoryForChunk(cat, cx, cz);
        counts[cat] = (counts[cat] ?? 0) + n;
      }
    }
  }

  /** NaturalSpawner.spawnCategoryForChunk + spawnCategoryForPosition */
  spawnCategoryForChunk(cat: MobCategory, cx: number, cz: number): number {
    const s = this.s, r = s.rand, w = s.world;
    const c = w.getChunk(cx, cz);
    if (!c) return 0;
    const bx = cx * 16 + r.nextInt(16), bz = cz * 16 + r.nextInt(16);
    const top = c.motionBlocking[(bz & 15) * 16 + (bx & 15)]! + 1;
    const y = r.nextInt(top + 1);
    if (y < 1) return 0;
    if (FULL_COLLISION[w.getState(bx, y, bz)]) return 0;
    let spawned = 0;
    for (let k = 0; k < 3; k++) {
      let x = bx, z = bz;
      let data: { type: string; minCount: number; maxCount: number } | null = null;
      let packSize = Math.ceil(r.nextFloat() * 4);
      let inGroup = 0;
      for (let j = 0; j < packSize; j++) {
        x += r.nextInt(6) - r.nextInt(6);
        z += r.nextInt(6) - r.nextInt(6);
        const px = x + 0.5, pz = z + 0.5;
        const pl = this.nearestPlayer(px, y, pz, -1, (p) => p.gameMode !== 3);
        if (!pl) continue;
        const d2 = (pl.x - px) ** 2 + (pl.y - y) ** 2 + (pl.z - pz) ** 2;
        // isRightDistanceToPlayerAndSpawnPoint
        if (d2 <= 576) continue;
        const ws = s.worldSpawn;
        if ((ws[0] + 0.5 - px) ** 2 + (ws[1] - y) ** 2 + (ws[2] + 0.5 - pz) ** 2 < 576) continue;
        if (!w.getChunk(x >> 4, z >> 4)) continue;
        if (!data) {
          data = this.randomSpawnerAt(cat, x, y, z, r);
          if (!data) break;
          packSize = data.minCount + r.nextInt(1 + data.maxCount - data.minCount);
        }
        const type = data.type;
        if (!MOB_TYPES[type]) continue;
        // isValidSpawnPostitionForType: monsters can't spawn beyond the despawn distance
        if (cat !== 'creature' && d2 > (cat === 'water_ambient' ? 4096 : 16384)) continue;
        if (!this.spawnPositionOk(type, x, y, z)) continue;
        const e = ENTITIES_BY_NAME.get(type)!;
        if (!noCollision(w, AABB.ofSize(px, y, pz, e.width, e.height))) continue;
        if (!this.checkSpawnRules(type, x, y, z, 'natural', r)) continue;
        const m = this.spawn(type, px, y, pz, 'natural', inGroup);
        if (!m) continue;
        spawned++;
        inGroup++;
        if (spawned >= 4) return spawned;
      }
    }
    return spawned;
  }

  /** NaturalSpawner.getRandomSpawnMobAt: weighted pick from the biome's spawner list. */
  randomSpawnerAt(cat: MobCategory, x: number, y: number, z: number, r: JavaRandom): { type: string; minCount: number; maxCount: number } | null {
    const biome = BIOMES[this.s.world.getBiome(x, y, z)]?.name ?? 'plains';
    const list = WORLDGEN.biomes[biome]?.spawners?.[cat] ?? [];
    let total = 0;
    for (const e of list) total += e.weight;
    if (total <= 0) return null;
    let i = r.nextInt(total);
    for (const e of list) {
      i -= e.weight;
      if (i < 0) return { type: e.type.replace(/^minecraft:/, ''), minCount: e.minCount, maxCount: e.maxCount };
    }
    return null;
  }

  /** SpawnPlacements: ON_GROUND (IN_WATER for drowned) with isValidSpawn / isValidEmptySpawnBlock. */
  spawnPositionOk(type: string, x: number, y: number, z: number): boolean {
    const w = this.s.world;
    if (type === 'drowned' || type === 'squid' || type === 'cod' || type === 'salmon') return FLUID[w.getState(x, y, z)] === 1 && !FULL_COLLISION[w.getState(x, y + 1, z)];
    return isValidSpawnOn(w.getState(x, y - 1, z)) && isValidEmptySpawnBlock(w.getState(x, y, z)) && isValidEmptySpawnBlock(w.getState(x, y + 1, z));
  }

  /** SpawnPlacements predicates (Monster.checkMonsterSpawnRules, Animal.checkAnimalSpawnRules, …). */
  checkSpawnRules(type: string, x: number, y: number, z: number, reason: SpawnReason, r: JavaRandom): boolean {
    const s = this.s, w = s.world;
    const C = MOB_TYPES[type];
    if (!C) return false;
    const proto = C.prototype as Mob;
    if (proto instanceof Animal) {
      const below = blockNameOf(w.getState(x, y - 1, z));
      const ground = type === 'wolf' ? below === 'grass_block' || below === 'snow' || below === 'snow_block' : type === 'mooshroom' ? below === 'mycelium' : below === 'grass_block';
      return ground && Math.max(w.getSkyLight(x, y, z), w.getBlockLight(x, y, z)) > 8;
    }
    if (type === 'bat') {
      // Bat.checkBatSpawnRules: below sea level, dark (outside the Halloween season)
      if (y >= 63) return false;
      if (r.nextBoolean()) return false;
      const darken = skyDarkenLevel(s.dayTime, s.rainLevel, s.thunderLevel * s.rainLevel);
      return Math.max(w.getSkyLight(x, y, z) - darken, w.getBlockLight(x, y, z)) <= r.nextInt(4);
    }
    if (type === 'squid') return y > 45 && y < 63;
    // WaterAnimal.checkSurfaceWaterAnimalSpawnRules: within 13 blocks below sea level
    if (type === 'cod' || type === 'salmon') return y >= 63 - 13 && y <= 63;
    // monsters
    if (s.difficulty === Difficulty.Peaceful) return false;
    if (type === 'slime') {
      // Slime.checkSlimeSpawnRules: swamps at night by moonlight, or slime chunks below y 40
      const biome = BIOMES[w.getBiome(x, y, z)]?.name ?? '';
      if ((biome === 'swamp' || biome === 'swamp_hills') && y > 50 && y < 70 && r.nextFloat() < 0.5 && r.nextFloat() < moonBrightness(s.dayTime)) {
        const darken = skyDarkenLevel(s.dayTime, s.rainLevel, s.thunderLevel * s.rainLevel);
        if (Math.max(w.getSkyLight(x, y, z) - darken, w.getBlockLight(x, y, z)) <= r.nextInt(8)) return true;
      }
      return r.nextInt(10) === 0 && isSlimeChunk(s.opts.seed, x >> 4, z >> 4) && y < 40;
    }
    if (!this.isDarkEnoughToSpawn(x, y, z, r)) return false;
    if (type === 'husk' || type === 'stray') {
      const c = w.getChunk(x >> 4, z >> 4);
      if (reason !== 'spawner' && !(c && c.skyTop[(z & 15) * 16 + (x & 15)]! <= y)) return false;
    }
    if (type === 'drowned') {
      const biome = BIOMES[w.getBiome(x, y, z)]?.name ?? '';
      const river = biome === 'river' || biome === 'frozen_river';
      if (!(river ? r.nextInt(15) === 0 : r.nextInt(40) === 0)) return false;
      if (y >= 63 - 5) return false;
    }
    return true;
  }

  /** Monster.isDarkEnoughToSpawn (1.17.1): sky light ≤ random(32), then raw brightness ≤ random(8). */
  isDarkEnoughToSpawn(x: number, y: number, z: number, r: JavaRandom): boolean {
    const s = this.s, w = s.world;
    if (w.getSkyLight(x, y, z) > r.nextInt(32)) return false;
    const darken = s.isThundering() ? 10 : skyDarkenLevel(s.dayTime, s.rainLevel, s.thunderLevel * s.rainLevel);
    const light = Math.max(w.getSkyLight(x, y, z) - darken, w.getBlockLight(x, y, z));
    return light <= r.nextInt(8);
  }

  /** NaturalSpawner.spawnMobsForChunkGeneration: creature packs placed while the chunk generates. */
  spawnForChunkGeneration(c: Chunk): void {
    const s = this.s, w = s.world;
    const r = s.rand;
    const biomeName = BIOMES[w.getBiome(c.x * 16 + 8, 64, c.z * 16 + 8)]?.name ?? 'plains';
    const bw = WORLDGEN.biomes[biomeName] as { spawners?: Record<string, { type: string; weight: number; minCount: number; maxCount: number }[]>; creature_spawn_probability?: number } | undefined;
    const list = bw?.spawners?.creature ?? [];
    if (!list.length) return;
    const prob = bw?.creature_spawn_probability ?? 0.1;
    const i0 = c.x * 16, j0 = c.z * 16;
    while (r.nextFloat() < prob) {
      let total = 0;
      for (const e of list) total += e.weight;
      let pick = r.nextInt(total);
      let data = list[0]!;
      for (const e of list) {
        pick -= e.weight;
        if (pick < 0) {
          data = e;
          break;
        }
      }
      const type = data.type.replace(/^minecraft:/, '');
      const n = data.minCount + r.nextInt(1 + data.maxCount - data.minCount);
      let l = i0 + r.nextInt(16), i1 = j0 + r.nextInt(16);
      const j1 = l, k1 = i1;
      let groupIndex = 0;
      for (let k = 0; k < n; k++) {
        let ok = false;
        for (let t = 0; !ok && t < 4; t++) {
          const yTop = this.topNonCollidingY(l, i1);
          const ent = ENTITIES_BY_NAME.get(type);
          if (MOB_TYPES[type] && ent && this.spawnPositionOk(type, l, yTop, i1)) {
            const f = ent.width;
            const d0 = Math.max(i0 + f, Math.min(i0 + 16 - f, l)), d1 = Math.max(j0 + f, Math.min(j0 + 16 - f, i1));
            if (noCollision(w, AABB.ofSize(d0, yTop, d1, ent.width, ent.height)) && this.checkSpawnRules(type, Math.floor(d0), yTop, Math.floor(d1), 'chunk_generation', r)) {
              if (this.spawn(type, d0, yTop, d1, 'chunk_generation', groupIndex++)) ok = true;
            }
          }
          l += r.nextInt(5) - r.nextInt(5);
          for (i1 += r.nextInt(5) - r.nextInt(5); l < i0 || l >= i0 + 16 || i1 < j0 || i1 >= j0 + 16; i1 = k1 + r.nextInt(5) - r.nextInt(5)) {
            l = j1 + r.nextInt(5) - r.nextInt(5);
          }
        }
      }
    }
  }

  private topNonCollidingY(x: number, z: number): number {
    const c = this.s.world.getChunk(x >> 4, z >> 4);
    return c ? c.motionBlocking[(z & 15) * 16 + (x & 15)]! : 64;
  }

  /** Mob.checkDespawn */
  checkDespawn(m: Mob): void {
    if (m.dead) return;
    if (this.s.difficulty === Difficulty.Peaceful && m.shouldDespawnInPeaceful()) {
      m.removed = true;
      return;
    }
    if (m.persistenceRequired) {
      m.noActionTime = 0;
      return;
    }
    const p = this.nearestPlayer(m.x, m.y, m.z, -1, (pl) => pl.gameMode !== 3);
    if (!p) return;
    const d2 = (p.x - m.x) ** 2 + (p.y - m.y) ** 2 + (p.z - m.z) ** 2;
    // MobCategory.despawnDistance: 64 for water_ambient (fish), 128 otherwise
    const far = m.category === 'water_ambient' ? 64 : 128;
    if (d2 > far * far && m.removeWhenFarAway(d2)) {
      m.removed = true;
      return;
    }
    if (m.noActionTime > 600 && m.rng.nextInt(800) === 0 && d2 > 32 * 32 && m.removeWhenFarAway(d2)) m.removed = true;
    else if (d2 < 32 * 32) m.noActionTime = 0;
  }

  // ------------------------------------------------------------------ combat
  /** Mob.doHurtTarget */
  doHurtTarget(m: Mob, t: Target): boolean {
    const dmg = m instanceof Zombie ? m.attackDamageValue() : m.meleeDamage();
    const src: DamageSource = { id: 'mob', scalesWithDifficulty: true, knockbackFrom: m, entity: { name: this.displayName(m), player: false } };
    const ok = isMob(t) ? t.hurt(src, dmg, m) : this.s.survival.hurt(t, src, dmg);
    if (ok && !isMob(t)) this.noteOwnerHurtBy(t, m);
    if (ok && m instanceof Zombie) m.afterHurtTarget(t);
    if (ok) m.afterMeleeHit(t);
    // Thorns on the player's armour hurts the attacking mob (Phase 7)
    if (ok && !isMob(t)) thorns(this.s, t, (d) => m.hurt({ id: 'thorns', entity: { name: t.name, player: true } }, d, t));
    if (ok && !isMob(t)) {
      const eff = this.s.difficulty; // getEffectiveDifficulty ≈ difficulty id (regional difficulty not modelled)
      // Husk.doHurtTarget: Hunger for 7 s × difficulty
      if (m instanceof Husk) this.addPlayerEffect(t, 'hunger', 140 * eff, 0);
      // CaveSpider.doHurtTarget: Poison 7 s on normal, 15 s on hard
      if (m instanceof CaveSpider && eff >= Difficulty.Normal) this.addPlayerEffect(t, 'poison', (eff === Difficulty.Hard ? 15 : 7) * 20, 0);
    }
    return ok;
  }

  /** Status effect on a player (shared EffectMap; mobs don't carry effects yet). */
  addPlayerEffect(p: ServerPlayer, effect: string, duration: number, amplifier: number): void {
    if (duration > 0) p.living.effects.add(effect, duration, amplifier, this.s.items.effectTarget(p));
  }

  setOnFire(t: Target, seconds: number): void {
    if (isMob(t)) t.setSecondsOnFire(seconds);
    else this.s.survival.setOnFire(t, seconds);
  }

  /** Player.attack on a mob: damage, crits, sprint knockback and sword sweeps. */
  playerAttack(p: ServerPlayer, t: Mob): void {
    const s = this.s;
    if (t.dead) return;
    const dx = t.x - p.x, dy = t.y - p.y, dz = t.z - p.z;
    if (dx * dx + dy * dy + dz * dz >= 36) return;
    const item = p.inventory.selectedStack?.id ?? 0;
    const ph = p.phys;
    ph.x = p.x;
    ph.y = p.y;
    ph.z = p.z;
    ph.updateFluidState();
    // Phase 7: Strength/Weakness, Haste/Fatigue, Sharpness/Smite/Bane/Impaling, Knockback, Sweeping Edge, Blindness
    const fx = p.living.effects;
    const ex = attackExtras(p);
    const res = computeAttack({
      item, attackStrengthTicker: p.attackStrengthTicker, sprinting: p.sprinting, fallDistance: p.fallDistance, onGround: p.onGround,
      onClimbable: ph.onClimbable(), inWater: ph.isInWater, walked: p.walkDist - p.walkDistO, speed: 0.1,
      damageBonus: 3 * (fx.amplifier('strength') + 1) - 4 * (fx.amplifier('weakness') + 1),
      speedMul: (1 + 0.1 * (fx.amplifier('haste') + 1)) * (1 - 0.1 * (fx.amplifier('mining_fatigue') + 1)),
      enchantBonus: damageBonus(p.inventory.selectedStack, mobTypeOf(t.type)), knockbackBonus: ex.knockback, blind: ex.blind, sweeping: ex.sweeping,
    });
    p.attackStrengthTicker = 0;
    const sx = p.x, sy = p.y, sz = p.z;
    if (res.knockback > 0 && res.charged && p.sprinting) s.playSound(null, 'entity.player.attack.knockback', 'player', sx, sy, sz, 1, 1);
    const src: DamageSource = { ...DAMAGE.playerAttack, entity: { name: p.name, player: true } };
    const hpBefore = t.health;
    // Fire Aspect: alight for the hit itself, then 4 s per level
    const lit = ex.fireAspect > 0 && !t.isOnFire();
    if (lit) t.setSecondsOnFire(1);
    const hit = t.hurt(src, res.damage, p);
    if (hit && ex.fireAspect > 0) t.setSecondsOnFire(ex.fireAspect * 4);
    if (!hit && lit) t.remainingFireTicks = 0;
    if (hit) this.combat(p).hurt = { mob: t, time: s.gameTime };
    if (!hit) {
      s.playSound(null, 'entity.player.attack.nodamage', 'player', sx, sy, sz, 1, 1);
      return;
    }
    const yr = (p.yaw * Math.PI) / 180;
    if (res.knockback > 0) {
      t.knockback(res.knockback * 0.5, Math.sin(yr), -Math.cos(yr));
      p.sprinting = false;
      p.stateDirty = true;
    }
    if (res.sweep) {
      // sweep: everything within the target's box inflated (1, 0.25, 1) and 3 blocks of the player
      const bb = t.bb().inflate(1, 0.25, 1);
      for (const o of this.nearbyMobs(t.x, t.z, 3)) {
        if (o === t || o.dead || !o.bb().intersects(bb)) continue;
        if ((o.x - p.x) ** 2 + (o.y - p.y) ** 2 + (o.z - p.z) ** 2 >= 9) continue;
        o.knockback(0.4, Math.sin(yr), -Math.cos(yr));
        o.hurt(src, res.sweepDamage, p);
      }
      s.playSound(null, 'entity.player.attack.sweep', 'player', sx, sy, sz, 1, 1);
    }
    if (res.critical) {
      s.playSound(null, 'entity.player.attack.crit', 'player', sx, sy, sz, 1, 1);
      t.broadcast({ t: 'animate', id: t.id, action: 4 });
      s.send(p, { t: 'animate', id: t.id, action: 4 });
    }
    if (!res.critical && !res.sweep) s.playSound(null, res.charged ? 'entity.player.attack.strong' : 'entity.player.attack.weak', 'player', sx, sy, sz, 1, 1);
    // weapons lose durability (swords 1, tools 2)
    const held = p.inventory.selectedStack;
    // Item.hurtEnemy: swords and tridents lose 1, digging tools 2, anything else nothing
    if (held) {
      const cost = hurtEnemyCost(held.id);
      if (cost) this.damageHeldItem(p, p.inventory.selected, cost);
    }
    void hpBefore;
    p.living.food.addExhaustion(EXHAUSTION.attack);
  }

  /** Right-click on a mob (vanilla Interact INTERACT). */
  interact(p: ServerPlayer, targetId: number, hand: number): void {
    const t = this.s.entities.get(targetId);
    if (!(t instanceof Mob) || t.dead || p.gameMode === 3) return;
    if ((t.x - p.x) ** 2 + (t.y - p.y) ** 2 + (t.z - p.z) ** 2 >= 36) return;
    // vanilla tries the main hand, then the off hand
    for (const h of hand === 1 ? [1] : [0, 1]) {
      if (t.interact(p, h)) {
        this.s.broadcastToTrackers(p, { t: 'animate', id: p.id, action: h === 1 ? 3 : 0 }, false);
        return;
      }
    }
  }

  /** ItemStack.shrink unless creative (Animal.usePlayerItem). */
  usePlayerItem(p: ServerPlayer, slot: number): void {
    if (p.gameMode === 1) return;
    const st = p.inventory.get(slot);
    if (!st) return;
    st.count--;
    if (st.count <= 0) p.inventory.set(slot, null);
    this.s.syncSlot(p, slot);
  }

  /** ItemUtils.createFilledResult: bucket → milk bucket. */
  fillContainer(p: ServerPlayer, slot: number, result: ItemStack): void {
    if (p.gameMode === 1) {
      if (p.inventory.find(result.id) < 0) {
        const left = p.inventory.add(result);
        if (left > 0) this.s.tossItem(p, { ...result, count: left });
        for (let i = 0; i < 36; i++) this.s.syncSlot(p, i);
      }
      return;
    }
    const st = p.inventory.get(slot)!;
    if (st.count === 1) {
      p.inventory.set(slot, result);
      this.s.syncSlot(p, slot);
      return;
    }
    st.count--;
    this.s.syncSlot(p, slot);
    const left = p.inventory.add(result);
    if (left > 0) this.s.tossItem(p, { ...result, count: left });
    for (let i = 0; i < 36; i++) this.s.syncSlot(p, i);
  }

  /** ItemStack.hurtAndBreak (no Unbreaking yet). */
  damageHeldItem(p: ServerPlayer, slot: number, amount: number): void {
    // ItemStack.hurtAndBreak via the shared item code (break event, creative exemption)
    this.s.items.damageHeld(p, slot === 40 ? 1 : 0, amount);
  }


  /** Entity.spawnAtLocation: drop an item at the mob (offset y), with the ItemEntity default toss. */
  spawnAtLocation(m: Mob, st: ItemStack, yOff = 0): ItemEntity | null {
    if (!st || st.count <= 0) return null;
    const r = this.s.rand;
    const e = new ItemEntity(this.s.allocateEntityId(), st);
    e.x = m.x;
    e.y = m.y + yOff;
    e.z = m.z;
    e.vx = r.nextDouble() * 0.2 - 0.1;
    e.vy = 0.2;
    e.vz = r.nextDouble() * 0.2 - 0.1;
    e.pickupDelay = 10;
    this.s.spawnEntity(e);
    return e;
  }

  /** LivingEntity.die → dropAllDeathLoot + experience */
  onMobDeath(m: Mob, src: DamageSource, attacker: Target | null): void {
    const s = this.s;
    void src;
    void attacker;
    const byPlayer = m.lastHurtByPlayerTime > 0;
    // Looting on the killer's main-hand weapon (Phase 7)
    const looting = attacker && !isMob(attacker) && 'inventory' in attacker ? entityEnchLevel('looting', (attacker as ServerPlayer).inventory) : 0;
    const dropLoot = !(m instanceof Animal && m.isBaby());
    if (this.doMobLoot && dropLoot) {
      const items = mobLoot(m.type, {
        looting, onFire: m.isOnFire(), killedByPlayer: byPlayer, random: () => s.rand.nextFloat(),
        sheared: m instanceof Sheep ? m.sheared : undefined, color: m instanceof Sheep ? DYE_COLORS[m.color] : undefined,
        size: m instanceof Slime ? m.size : undefined,
      });
      for (const it of items) {
        // split into stacks
        let n = it.count;
        while (n > 0) {
          const k = Math.min(n, maxStackSize(it.id));
          this.spawnAtLocation(m, { id: it.id, count: k, damage: 0 });
          n -= k;
        }
      }
      // Mob.dropCustomDeathLoot: equipment (8.5% + 1%/looting, randomly damaged), saddles
      const eq = m.mainHand;
      if (eq && byPlayer && Math.max(m.rng.nextFloat() - looting * 0.01, 0) < m.handDropChance) {
        const max = ITEMS_BY_ID[eq.id]?.maxDurability ?? 0;
        const st = { ...eq };
        if (max > 0 && m.handDropChance <= 1) st.damage = max - m.rng.nextInt(1 + m.rng.nextInt(Math.max(max - 3, 1)));
        this.spawnAtLocation(m, st);
      }
      if (m instanceof Enderman && m.carried) {
        const it = itemForBlock(m.carried);
        if (it) this.spawnAtLocation(m, { id: it, count: 1, damage: 0 });
      }
      if (m instanceof Pig && m.saddled) this.spawnAtLocation(m, { id: itemIdOf('saddle'), count: 1, damage: 0 });
    }
    // experience: only when a player hurt it in the last 5 s (or always-dropping mobs)
    if (byPlayer && this.doMobLoot) {
      const xp = m.experienceReward();
      if (xp > 0) s.spawnExperience(m.x, m.y, m.z, xp);
    }
  }

  // ------------------------------------------------------------------ projectiles / explosions
  /** AbstractSkeleton.performRangedAttack: arrow at the target's lower third, velocity 1.6, inaccuracy 14 − 4×difficulty. */
  shootArrow(m: Mob, t: Target, power: number, effect: string | null): Arrow {
    const s = this.s;
    const a = new Arrow(s.newEntityId(), s.items.arrowHost, { id: itemIdOf(effect ? 'tipped_arrow' : 'arrow'), count: 1, damage: 0 });
    a.ownerId = m.id;
    a.pickup = Pickup.Disallowed;
    a.x = m.x;
    a.y = m.y + m.eyeHeight - 0.1;
    a.z = m.z;
    // setEnchantmentEffectsFromEntity: base damage power×2 + gaussian×0.25 + difficulty×0.11
    a.baseDamage = power * 2 + m.rng.nextGaussian() * 0.25 + s.difficulty * 0.11;
    const th = isMob(t) ? t.height : targetEye(t) / 0.9;
    const dx = t.x - m.x, dy = t.y + th / 3 - a.y, dz = t.z - m.z;
    const d3 = Math.hypot(dx, dz);
    a.shoot(dx, dy + d3 * 0.2, dz, 1.6, 14 - s.difficulty * 4);
    s.spawnEntity(a);
    return a;
  }

  mobById(id: number): Mob | null {
    const e = this.s.entities.get(id);
    return e instanceof Mob && !e.removed ? e : null;
  }

  /** Creeper explosions go through the shared Explosion (server/src/game/explosion.ts). */
  explode(source: Mob | null, x: number, y: number, z: number, radius: number, destroy: boolean): void {
    explode(this.s, x, y, z, radius, false, destroy ? 'destroy' : 'none', source);
  }

  // ------------------------------------------------------------------ network
  /** Packets that follow addEntity for a mob. */
  onStartTracking(p: ServerPlayer, e: ServerEntity): void {
    if (!(e instanceof Mob)) return;
    const s = this.s;
    const data = mobDataOf(e);
    for (const k in data) s.send(p, { t: 'mobData', id: e.id, key: k, value: data[k]! });
    s.send(p, { t: 'entityMove', id: e.id, x: e.x, y: e.y, z: e.z, yaw: e.yaw, pitch: e.pitch, headYaw: e.yHeadRot, onGround: e.onGround });
    if (e.isOnFire()) s.send(p, { t: 'entityState', id: e.id, flags: 1, pose: 'standing', frozen: 0 });
    if (e.mainHand) s.send(p, { t: 'equipment', id: e.id, mainHand: e.mainHand.id, offHand: 0 });
  }

  /** Per-tick mob state broadcast (ServerEntity.sendChanges). */
  sync(): void {
    const s = this.s;
    for (const m of this.mobs()) {
      const flags = m.mobFlags(), variant = m.variant();
      if (m.flagsDirty || flags !== m.sentFlags || variant !== m.sentVariant) {
        m.flagsDirty = false;
        m.sentFlags = flags;
        m.sentVariant = variant;
        // only the keys whose value changed
        const data = mobDataOf(m);
        for (const k in data) {
          if (m.sentData[k] === data[k]) continue;
          m.sentData[k] = data[k]!;
          m.broadcast({ t: 'mobData', id: m.id, key: k, value: data[k]! });
        }
      }
      const fire = m.isOnFire();
      if (fire !== m.sentOnFire) {
        m.sentOnFire = fire;
        m.broadcast({ t: 'entityState', id: m.id, flags: fire ? 1 : 0, pose: m.dead ? 'dying' : 'standing', frozen: 0 });
      }
      const main = m.mainHand?.id ?? 0;
      if (main !== m.sentMainHand) {
        m.sentMainHand = main;
        m.broadcast({ t: 'equipment', id: m.id, mainHand: main, offHand: 0 });
      }
      if (m.x !== m.sentX || m.y !== m.sentY || m.z !== m.sentZ || m.yaw !== m.sentYaw || m.yHeadRot !== m.sentHeadYaw || m.pitch !== m.sentPitch) {
        m.sentX = m.x;
        m.sentY = m.y;
        m.sentZ = m.z;
        m.sentYaw = m.yaw;
        m.sentHeadYaw = m.yHeadRot;
        m.sentPitch = m.pitch;
        m.broadcast({ t: 'entityMove', id: m.id, x: m.x, y: m.y, z: m.z, yaw: m.yaw, pitch: m.pitch, headYaw: m.yHeadRot, onGround: m.onGround });
      }
      if (m.velocityDirty) {
        m.velocityDirty = false;
        m.broadcast({ t: 'entityMotion', id: m.id, vx: m.vx, vy: m.vy, vz: m.vz });
      }
    }
    void s;
  }
}

/** BlockBehaviour.isValidSpawn for ordinary mobs: a sturdy top face, not glass/leaves/ice/bedrock/barrier, light < 14. */
export function isValidSpawnOn(state: number): boolean {
  if (state === 0) return false;
  const n = blockNameOf(state);
  if (n === 'bedrock' || n === 'barrier' || n.endsWith('glass') || n.endsWith('_leaves') || n === 'ice' || n === 'packed_ice' || n === 'magma_block' || n === 'soul_sand' && false) return false;
  if (LIGHT_EMIT[state]! >= 14) return false;
  // isFaceSturdy(UP): a collision box covering the whole top face
  return collisionBoxes(state).some((b) => b[4] >= 1 && b[0] <= 0 && b[2] <= 0 && b[3] >= 1 && b[5] >= 1);
}

/** NaturalSpawner.isValidEmptySpawnBlock */
export function isValidEmptySpawnBlock(state: number): boolean {
  if (FULL_COLLISION[state]) return false;
  if (FLUID[state]) return false;
  const n = blockNameOf(state);
  if (n.endsWith('rail') || n === 'redstone_block' || n === 'lever' || n.endsWith('_button') || n === 'redstone_torch' || n.endsWith('pressure_plate')) return false;
  if (n === 'fire' || n === 'soul_fire' || n === 'lava' || n === 'magma_block' || n === 'wither_rose' || n === 'sweet_berry_bush' || n === 'cactus' || n === 'powder_snow') return false;
  if ((n === 'campfire' || n === 'soul_campfire') && getProp(state, 'lit') === true) return false;
  return true;
}

function itemIdOf(name: string): number {
  for (const it of ITEMS_BY_ID) if (it?.name === name) return it.id;
  return 0;
}

/** /summon <mob> [pos] [nbt]: the common entity NBT tags (IsBaby, Age, Size, Color, Sheared, powered, Saddle, PersistenceRequired). */
for (const type of Object.keys(MOB_TYPES)) {
  commandHooks.summon.set(type, (server, x, y, z, nbt) => {
    const m = server.mobs.spawn(type, x, y, z, 'command');
    if (!m || !nbt) return m;
    const num = (tag: string): number | null => {
      const r = new RegExp(`\\b${tag}\\s*:\\s*(-?\\d+)`).exec(nbt);
      return r ? Number(r[1]) : null;
    };
    const baby = num('IsBaby'), age = num('Age'), size = num('Size'), color = num('Color'), sheared = num('Sheared'), powered = num('powered'), saddle = num('Saddle'), persist = num('PersistenceRequired');
    if (m instanceof Zombie && baby !== null) m.baby = baby !== 0;
    if (m instanceof Animal && age !== null) m.setAge(age);
    if (m instanceof Slime && size !== null) m.setSize(Math.max(1, size + 1));
    if (m instanceof Sheep) {
      if (color !== null) m.color = color & 15;
      if (sheared !== null) m.sheared = sheared !== 0;
    }
    if (m instanceof Creeper && powered !== null) m.powered = powered !== 0;
    if (m instanceof Pig && saddle !== null) m.saddled = saddle !== 0;
    if (persist !== null) m.persistenceRequired = persist !== 0;
    m.flagsDirty = true;
    return m;
  });
}

/**
 * The mobData keys of a mob (MOB_DATA_KEYS in packets.ts): baby, aggressive, color, sheared,
 * swell_dir, charged, saddle, size, carried, hanging, bow.
 */
export function mobDataOf(m: Mob): Record<string, number> {
  const f = m.mobFlags();
  const d: Record<string, number> = { baby: f & MOB_FLAG.BABY ? 1 : 0, aggressive: f & MOB_FLAG.AGGRESSIVE ? 1 : 0 };
  if (m instanceof Sheep) {
    d.color = m.color;
    d.sheared = m.sheared ? 1 : 0;
  }
  if (m instanceof Creeper) {
    d.swell_dir = m.swellDir > 0 ? 1 : -1;
    d.charged = m.powered ? 1 : 0;
  }
  if (m instanceof Pig) d.saddle = m.saddled ? 1 : 0;
  if (m instanceof Slime || m instanceof Phantom) d.size = m.size;
  if (m instanceof Enderman) d.carried = m.carried;
  if (m instanceof Bat) d.hanging = m.resting ? 1 : 0;
  if (m instanceof Skeleton) d.bow = m.holdingBow() ? 1 : 0;
  if (m instanceof Villager) {
    d.profession = PROFESSION_IDS.indexOf(m.profession);
    d.level = m.level;
    d.sleeping = m.sleeping ? 1 : 0;
    d.variant = Math.max(0, VILLAGER_TYPES.indexOf(m.villagerType as (typeof VILLAGER_TYPES)[number]));
  }
  if (m instanceof ZombieVillager) {
    const v = m.villagerData;
    d.profession = v ? PROFESSION_IDS.indexOf(v.profession) : 0;
    d.level = v?.level ?? 1;
    d.variant = Math.max(0, VILLAGER_TYPES.indexOf((v?.type ?? 'plains') as (typeof VILLAGER_TYPES)[number]));
  }
  if (m instanceof AbstractVillager) d.unhappy = m.unhappyCounter > 0 ? 1 : 0;
  if (m instanceof SnowGolem) d.pumpkin = m.pumpkin ? 1 : 0;
  if (m instanceof AbstractHorse) {
    d.saddle = m.saddled ? 1 : 0;
    d.tame = m.tame ? 1 : 0;
    d.aggressive = m.standCounter > 0 ? 1 : 0;
  }
  if (m instanceof EndCrystal) d.beam = m.beamTarget;
  if (m instanceof AbstractChestedHorse) d.chest = m.hasChest ? 1 : 0;
  if (m instanceof Horse) d.variant = m.horseVariant;
  if (m instanceof Rabbit || m instanceof Cat) d.variant = m.variant();
  if (m instanceof Cat) {
    d.tame = m.tame ? 1 : 0;
    d.sitting = m.tame && m.orderedToSit ? 1 : 0;
  }
  if (m instanceof Wolf) {
    d.tame = m.tame ? 1 : 0;
    d.sitting = m.sitting ? 1 : 0;
    d.health = Math.ceil(m.health);
    d.aggressive = m.angerTime > 0 || (!!m.target && !m.tame) ? 1 : 0;
  }
  return d;
}
