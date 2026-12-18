// The shipped build has monsters turned off; the unit tests still exercise monster AI,
// so they run with monsters on unless a test passes { monsters: false } explicitly.
import { MONSTER_SETTINGS } from '../../server/src/game/mobs/manager';
MONSTER_SETTINGS.enabledByDefault = true;
