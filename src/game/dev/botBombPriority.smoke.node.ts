// node --experimental-transform-types src/game/dev/botBombPriority.smoke.node.ts
import assert from "node:assert/strict";
import { BombMode, sitesFromMap, type Vec3 } from "../bombMode.ts";
import { BotBombDriver, type BombBot } from "../botBomb.ts";

interface TestBot extends BombBot { feet: Vec3 }
const bot = (id: string, team: number, feet: Vec3, inCombat = false): TestBot => ({
  id, team, feet, inCombat, alive: true, holding: false, holdKind: null,
});

const bomb = new BombMode(sitesFromMap([[10, 0, 10]]));
bomb.plant(0, [10, 0, 10]);
const stuck = bot("stuck", 1, [13, 0, 10], true);
const replacement = bot("replacement", 1, [30, 0, 10], true);
const goals = new Map<string, Vec3 | null>();
let uninstalledBy = "";
const driver = new BotBombDriver<TestBot>(bomb, {
  feet: (b) => b.feet,
  goto: (b, p) => goals.set(b.id, p),
  install: () => {},
  uninstall: (b) => { uninstalledBy = b.id; bomb.defuse(); },
});

driver.update(0.1, [stuck, replacement], 1);
assert.equal(driver.defuser?.id, "stuck");
assert.deepEqual(goals.get("stuck"), [10, 0, 10]);

// The nearest defender never reaches the bomb: after the timeout another defender takes over.
for (let t = 0; t < 10.1; t += 0.1) driver.update(0.1, [stuck, replacement], 1);
assert.equal(driver.defuser?.id, "replacement");
assert.deepEqual(goals.get("replacement"), [10, 0, 10]);

// Combat state alone does not cancel the hold once the replacement reaches the bomb.
replacement.feet = [11, 0, 10];
for (let t = 0; t < 7.1; t += 0.1) driver.update(0.1, [stuck, replacement], 1);
assert.equal(uninstalledBy, "replacement");
assert.equal(bomb.state, "defused");
console.log("botBomb priority smoke ok");
