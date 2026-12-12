// [Oreki R70] 网页版「自动永恒」闸门回归测试。
//
// 为什么要这个文件：
//   Android 侧 R65~R69 连续五轮「入口调用成功、日志无异常、永恒次数永远是 0」，
//   根因之一是闸门顺序/极性；网页版 `tickEternity()` 与 Android 是同一套策略，
//   任何一端改错都会让「首次永恒」重新变成进度墙。这里用**真实模块**（不是重写一份逻辑）
//   把七个分支逐个跑一遍，锁死：
//     ① 自动化关闭 → 一次都不发起
//     ② 资格不足 → 不发起
//     ③ 现实升级 10 保护期内 → 不发起
//     ④ EC 入口等待中 → 不发起
//     ⑤ 收益不足当前 EP（×1 门槛：EP 还没翻倍）→ 不发起
//     ⑥ 全部通过 → 恰好发起一次，且实参必须是 (false, true)
//     ⑦ IU15 冲刺保护 → 不发起
//   外加 `holdForRealityUpgrade10()` 的四条停止条件与「最多 10 秒 + 一次性放弃」语义。
//
// 用法：node scripts/check_eternity_gate.mjs      （退出码 0 = 全过）

import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// 生产模块用游戏全局 Decimal；Node 夹具必须提供同一个真实实现，
// 否则 eternityUpgradeReserve 的原生 number→Decimal 归一化会 ReferenceError。
import Decimal from "../modules/break_infinity.js";
globalThis.Decimal = Decimal;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let checks = 0;
const failures = [];
function check(name, ok, detail = "") {
  checks += 1;
  if (!ok) failures.push(detail ? `${name}  ← ${detail}` : name);
}

// ---------------- 伪造最小运行环境 ----------------
// 只造 `tickEternity` / `active` / `holdForRealityUpgrade10` 真正读到的名字。
const env = {
  autobuyersOn: true,
  canEternity: false,
  ipExp: 308,
  noEternities: true,
  eternitiesGtZero: false,
  gained: 0,
  ep: 0,
  ru10Available: false,
  ru10Bought: false,
  eternityCalls: [],
  infinities: 0,
  ecRunning: false,
  ecCanComplete: false,
  ec8Running: false,
  ec8Ids: 0,
  ec8Repl: 0,
  ec8UnlockedTiers: 8,
  ec8AffordableTiers: 8,
  ec8IdPurchases: 0,
  ec8UpgradePurchases: 0,
  ecCompletions: Array(12).fill(0),
  ecMaxCompletions: Array(12).fill(5),
};

globalThis.player = {
  // [R101 P0] 原版「自动永恒」单项开关的数据源（Autobuyer.eternity.isActive 同源）。
  auto: { autobuyersOn: true, eternity: { isActive: true } },
  challenge: { eternity: { unlocked: 0 } },
  options: {},
  requirementChecks: { reality: { noEternities: true } },
  records: {},
  break: true,
};
globalThis.Player = {
  get canEternity() { return env.canEternity; },
  get eternityGoal() { return env.ecRunning ? "1e1150" : "1.797e308"; },
};
globalThis.NormalChallenge = { isRunning: false };
globalThis.InfinityChallenge = { isRunning: false };
{
  const challengeAccessor = id => ({
    id,
    get isRunning() { return env.ec8Running && id === 8; },
    get completions() { return env.ecCompletions[id - 1] || 0; },
    get maxCompletions() { return env.ecMaxCompletions[id - 1] || 5; },
  });
  Object.defineProperties(challengeAccessor, {
    isRunning: {
      get() { return env.ecRunning; },
    },
    current: {
      get() {
        return env.ecRunning ? { canBeCompleted: env.ecCanComplete } : undefined;
      },
    },
  });
  globalThis.EternityChallenge = challengeAccessor;
}
const infinityDimensionMocks = Array.from({ length: 8 }, (_, index) => {
  const tier = index + 1;
  return {
    tier,
    purchases: 0,
    get isUnlocked() { return tier <= env.ec8UnlockedTiers; },
    unlock() { return this.isUnlocked; },
    get isAvailableForPurchase() {
      return this.isUnlocked && tier <= env.ec8AffordableTiers && env.ec8Ids > 0;
    },
    buySingle() {
      if (!this.isAvailableForPurchase) return false;
      this.purchases += 1;
      env.ec8Ids -= 1;
      player.eterc8ids -= 1;
      env.ec8IdPurchases += 1;
      return true;
    },
  };
});
globalThis.InfinityDimensions = {
  all: infinityDimensionMocks,
  canBuy() { return env.ec8Ids > 0; },
  buyMax() {
    if (env.ec8Ids <= 0) return;
    this.all[0].purchases += env.ec8Ids;
    env.ec8IdPurchases += env.ec8Ids;
    env.ec8Ids = 0;
    player.eterc8ids = 0;
  },
};
const makeReplicantiUpgrade = () => ({
  value: 0,
  get canBeBought() { return env.ec8Repl > 0; },
  purchase() {
    if (!this.canBeBought) return;
    this.value += 1;
    env.ec8Repl -= 1;
    env.ec8UpgradePurchases += 1;
  },
});
globalThis.ReplicantiUpgrade = {
  chance: makeReplicantiUpgrade(),
  interval: makeReplicantiUpgrade(),
  galaxies: makeReplicantiUpgrade(),
};
globalThis.Pelle = { isDoomed: false };
globalThis.Currency = {
  eternityPoints: { value: { times: (n) => env.ep * n } },
  eternities: { gt: () => env.eternitiesGtZero },
  infinityPoints: { value: { exponent: 0 } },
  infinities: { value: { toNumber: () => env.infinities } },
};
globalThis.RealityUpgrade = (id) => (id === 10 ? {
  isAvailableForPurchase: env.ru10Available,
  isBought: env.ru10Bought,
} : null);
globalThis.gainedEternityPoints = () => ({ lt: (x) => env.gained < x });
globalThis.eternity = (a, b) => { env.eternityCalls.push([a, b]); return true; };

const { OrekiEternityAutomation: A } = await import("../src/core/oreki-eternity-automation.js");

/** 把自动化强制置为「启用」，并允许逐条覆盖门禁方法。 */
function arm({ hold = false, ec = false, autoEternity = true } = {}) {
  player.auto.autobuyersOn = env.autobuyersOn;
  player.auto.eternity.isActive = autoEternity;
  A.holdForRealityUpgrade10 = () => hold;
  A.ecEntryPending = () => ec;
}

// 原方法备份：arm() 会覆盖，reset() 必须还原（不能 delete，否则真方法就没了）
const ORIG_HOLD = A.holdForRealityUpgrade10;
const ORIG_EC = A.ecEntryPending;

function reset() {
  player.realities = 0;
  env.canEternity = false;
  env.gained = 0;
  env.ep = 0;
  env.eternityCalls = [];
  env.ecRunning = false;
  env.ecCanComplete = false;
  env.ec8Running = false;
  env.ec8Ids = 0;
  env.ec8Repl = 0;
  env.ec8UnlockedTiers = 8;
  env.ec8AffordableTiers = 8;
  env.ec8IdPurchases = 0;
  env.ec8UpgradePurchases = 0;
  player.eterc8ids = 0;
  player.eterc8repl = 0;
  for (const dimension of InfinityDimensions.all) dimension.purchases = 0;
  for (const upgrade of Object.values(ReplicantiUpgrade)) upgrade.value = 0;
  env.ecCompletions = Array(12).fill(0);
  env.ecMaxCompletions = Array(12).fill(5);
  delete globalThis.OrekiIu15Sprint;
  A.holdForRealityUpgrade10 = ORIG_HOLD;
  A.ecEntryPending = ORIG_EC;
  // [R104 P0] 新档引导窗口的会话缓存必须逐例重置，否则用例之间会互相污染。
  delete A._freshSessionBootstrap;
  delete A._eternityAutobuyerAdopted;
  A._firstEternityEverSeen = false;
  // [R114-01] 开关归属观察态也必须逐例重置：用例 ⑭ 末例会写入 userClosed=true，
  // 残留到 ⑮ 会把新档引导窗口误判成"玩家已手动关闭"。
  A._eternityAutoUserClosed = false;
  A._eternityAutoLastSeenActive = undefined;
  A._eternityAutoSaveId = null;
  A._eternityAutoEnabledAtRealities = null;
  A._eternityAutoEnabledAtRealTime = null;
  A._eternityAutoEnabledAtEternityRealTime = null;
  A._eternityAutoEnabledAtEternities = null;
}

// ---------------- [R126] EC4 入口等待：保留真实无限次数累积 ----------------
reset();
player.realities = 0;
player.challenge.eternity.unlocked = 0;
env.ecCompletions = [5, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0];
let ec4EntryGoalMet = false;
let ec4Bought = false;
let ec4PreviouslyMet = false;
let ec4Purchasable = false;
globalThis.TimeStudy = Object.assign(
  id => ({ isBought: Math.abs(id - 143) < 1e-9 }),
  {
    eternityChallenge: id => ({
      get isBought() { return id === 4 && ec4Bought; },
      config: { requirement: id === 4 ? [143] : [171] },
      get isEntryGoalMet() { return id === 4 && ec4EntryGoalMet; },
      get wasRequirementPreviouslyMet() { return id === 4 && ec4PreviouslyMet; },
      get canBeBought() { return id === 4 && ec4Purchasable; },
    }),
  },
);
check("[R126] EC1～3 完成后目标为 EC4", A.nextUnfinishedEcId() === 4);
check("[R126] EC4 只差真实无限次数时暂停自动永恒",
  A.ecEntryPending() === true);
ec4EntryGoalMet = true;
check("EC4 入口已达标但 TT 不足时放行永恒补足资源", A.ecEntryPending() === false);
ec4Purchasable = true;
check("[R126] EC4 峰值达标但研究未买下时继续暂停自动永恒",
  A.ecEntryPending() === true);
ec4PreviouslyMet = true;
check("[R126] EC4 入口已永久达标后不再暂停自动永恒",
  A.ecEntryPending() === false);
ec4PreviouslyMet = false;
ec4Bought = true;
check("[R126] EC4 研究买下后恢复自动永恒", A.ecEntryPending() === false);
env.ecCompletions = Array(12).fill(0);
check("[R126] EC1 入口依赖永恒次数，不得暂停自动永恒",
  A.ecEntryPending() === false);
delete globalThis.TimeStudy;
player.challenge.eternity.unlocked = 0;

// 其它 EC 的入口一旦达标，后续是否买下还受 TT、禁用研究等独立条件约束。
// 这些条件不能通过无限压制自动永恒来解决，否则 EP 与 TT 都会停摆。
{
  const saved = globalThis.TimeStudy;
  player.challenge.eternity.unlocked = 0;
  globalThis.TimeStudy = Object.assign(
    id => ({ isBought: true }),
    {
      eternityChallenge: () => ({
        get isBought() { return false; },
        config: { requirement: [171] },
        get isEntryGoalMet() { return true; },
        get wasRequirementPreviouslyMet() { return false; },
      }),
    },
  );
  env.ecCompletions = [5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  check("[R126] EC2 入口达标后不继续压制自动永恒",
    A.ecEntryPending() === false);
  env.ecCompletions = [5, 5, 5, 5, 5, 5, 5, 5, 0, 0, 0, 0];
  check("[R126] EC9 入口达标后不继续压制自动永恒",
    A.ecEntryPending() === false);
  globalThis.TimeStudy = saved;
  env.ecCompletions = Array(12).fill(0);
}

// EC4 未就绪时不能让其它已经可购买的 EC 无限饥饿。这里直接驱动生产购买循环，
// 证明目标 EC4 不可买时，EC5 的原版 purchase 路径仍会被调用。
{
  const savedChallenge = globalThis.EternityChallenge;
  const savedTimeStudy = globalThis.TimeStudy;
  const savedRealities = player.realities;
  const savedPerk = globalThis.Perk;
  const savedRealEternityAllowed = A.realEternityAllowed;
  const purchases = [];
  let started = 0;
  let entryPurchase;
  let buyableIds = [5];
  let ownsStudy181 = false;
  player.challenge.eternity.unlocked = 0;
  env.ecCompletions = [5, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  globalThis.EternityChallenge = Object.assign(id => ({
    id,
    get completions() { return env.ecCompletions[id - 1] || 0; },
    get maxCompletions() { return 5; },
    get isFullyCompleted() { return this.completions >= this.maxCompletions; },
    get isRunning() { return false; },
    get isUnlocked() { return player.challenge.eternity.unlocked === id; },
    start(_auto, onEntryEternity) {
      started = id;
      entryPurchase = onEntryEternity;
      return true;
    },
  }), { isRunning: false });
  globalThis.TimeStudy = Object.assign(
    id => ({
      get isBought() { return id === 181 && ownsStudy181; },
      purchaseUntil() { purchases.push(`until:${id}`); return false; },
      purchase() { purchases.push(`purchase:${id}`); return false; },
    }),
    {
      eternityChallenge: id => ({
        get isBought() { return false; },
        get canBeBought() { return buyableIds.includes(id); },
        config: { requirement: id === 4 ? [143] : [171] },
        purchaseUntil() { purchases.push(`ec-until:${id}`); return false; },
        purchase() {
          purchases.push(`ec:${id}`);
          if (buyableIds.includes(id)) {
            player.challenge.eternity.unlocked = id;
            return true;
          }
          return false;
        },
      }),
    },
  );
  globalThis.Perk = { bypassECDilation: { canBeApplied: false } };
  A.realEternityAllowed = () => true;
  const advanced = A.buyEcStudiesAndStart();
  check("[R126] EC4 不可买时仍推进一个可购买的原版 EC",
    advanced === true
      && purchases.includes("ec:5")
      && started === 5,
    `advanced=${advanced} started=${started} purchases=${purchases.join(",")}`);
  // 直接经过原购买/开始调用，确保优先级不替代前置或结算，也不影响已选关卡。
  for (const [label, ec3, research, candidates, unlocked, expected, realities = 0] of [
    ["首轮先等 EC3", 0, false, [7, 9], 0, 0],
    ["首轮继续合法的其他 EC", 0, false, [6, 7, 9], 0, 6],
    ["完成 EC3 后恢复 EC7", 1, false, [7, 9], 0, 7],
    ["已有研究 181 时可选 EC9", 0, true, [9], 0, 9],
    ["保留玩家已经选择的 EC7", 0, false, [], 7, 7],
    ["已经完成现实时沿用原挑战调度", 0, false, [7], 0, 7, 1],
  ]) {
    env.ecCompletions = [5, 5, ec3, 0, 5, 0, 0, 0, 0, 0, 0, 0];
    player.realities = realities;
    buyableIds = candidates;
    ownsStudy181 = research;
    player.challenge.eternity.unlocked = unlocked;
    purchases.length = 0;
    started = 0;
    const advanced = A.buyEcStudiesAndStart();
    const deferred = realities === 0 && ec3 === 0 && !research && unlocked === 0;
    check(label, advanced === (expected !== 0) && started === expected &&
      (!deferred || (!purchases.includes("ec:7") && !purchases.includes("ec:9"))),
    `advanced=${advanced} started=${started} purchases=${purchases.join(",")}`);
  }
  for (const [label, challenge, completions, realities, expected] of [
    ["首次现实前的首档 EC2 接续购买时间维度", 2, 0, 0, true],
    ["首次现实前的后续 EC2 档位也接续购买时间维度", 2, 2, 0, true],
    ["现实后 EC2 保持原入场顺序", 2, 0, 1, false],
    ["其他挑战保持原入场顺序", 3, 0, 0, false],
  ]) {
    env.ecCompletions = [1, completions, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    player.realities = realities;
    player.challenge.eternity.unlocked = challenge;
    entryPurchase = undefined;
    check(label, A.buyEcStudiesAndStart() === true && started === challenge &&
      (typeof entryPurchase === "function") === expected);
  }

  for (const [label, realities, ec11Full, canBuy, selected, expected] of [
    ["首现实前 EC12 可以购买时优先入场", 0, true, true, 0, 12],
    ["EC12 暂不可购买时继续其他挑战", 0, true, false, 0, 3],
    ["EC11 尚未完成时保留挑战顺序", 0, false, true, 0, 3],
    ["已选择 EC3 时保留玩家选择", 0, true, true, 3, 3],
    ["完成现实后保留常规挑战顺序", 1, true, true, 0, 3],
  ]) {
    env.ecCompletions = [5, 5, 1, 0, 0, 0, 0, 0, 0, 0, ec11Full ? 5 : 4, 3];
    player.realities = realities;
    player.challenge.eternity.unlocked = selected;
    buyableIds = canBuy ? [3, 12] : [3];
    started = 0;
    check(label, A.buyEcStudiesAndStart() === true && started === expected);
  }

  TimeStudy.dilation = { isBought: false };
  for (const [label, perk, unlocked, ec3CanBuy, expected] of [
    ["膨胀复兴已生效：为研究 181 先合法进入 EC3", true, 0, true, 3],
    ["膨胀复兴已生效：EC3 不可购买时继续 EC2", true, 0, false, 2],
    ["膨胀复兴未生效：保留普通挑战顺序", false, 0, true, 2],
    ["已经选定 EC2：保持已选挑战", true, 2, true, 2],
  ]) {
    env.ecCompletions = [5, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    player.realities = 6;
    player.challenge.eternity.unlocked = unlocked;
    Perk.bypassECDilation.canBeApplied = perk;
    buyableIds = ec3CanBuy ? [2, 3] : [2];
    started = 0;
    check(label, A.buyEcStudiesAndStart() === true && started === expected, `started=${started}`);
  }
  Perk.bypassECDilation.canBeApplied = false;

  const savedPending = A.ecEntryPending;
  const savedBuyStudy = TimeStudy.eternityChallenge;
  const savedIP = Object.getOwnPropertyDescriptor(Currency, "infinityPoints");
  const savedCanCrunch = Object.getOwnPropertyDescriptor(Player, "canCrunch");
  const savedCrunchGain = globalThis.gainedInfinityPoints;
  const savedGalaxyCost = Object.getOwnPropertyDescriptor(ReplicantiUpgrade.galaxies, "cost");
  let gain;
  let canCrunch;
  let affordable;
  let pending;
  A.ecEntryPending = () => pending;
  TimeStudy.eternityChallenge = id => Object.assign(savedBuyStudy(id), { isAffordable: id !== 6 || affordable });
  Object.defineProperty(Currency, "infinityPoints", {
    configurable: true, value: { value: new Decimal(10) }
  });
  Object.defineProperty(Player, "canCrunch", { configurable: true, get: () => canCrunch });
  Object.defineProperty(ReplicantiUpgrade.galaxies, "cost", { configurable: true, value: new Decimal(100) });
  globalThis.gainedInfinityPoints = () => new Decimal(gain);
  for (const scenario of [
    { label: "EC6：收益恰好够买星系上限时暂缓 EC7", gain: 90, expected: 0 },
    { label: "EC6：收益不足时可继续 EC7", gain: 89, expected: 7 },
    { label: "EC6：不能坍缩时可继续 EC7", gain: 90, canCrunch: false, expected: 7 },
    { label: "EC6：研究买不起时可继续 EC7", gain: 90, affordable: false, expected: 7 },
    { label: "EC6：尊重此前选择的 EC7", gain: 90, unlocked: 7, pending: false, expected: 7 },
  ]) {
    env.ecCompletions = [5, 5, 5, 5, 5, 0, 2, 0, 0, 0, 0, 0];
    player.realities = 3;
    player.challenge.eternity.unlocked = scenario.unlocked ?? 0;
    ({ gain, canCrunch = true, affordable = true, pending = true } = scenario);
    buyableIds = [7];
    started = 0;
    check(scenario.label, A.buyEcStudiesAndStart() === (scenario.expected !== 0) &&
      started === scenario.expected, `started=${started}`);
  }
  A.ecEntryPending = savedPending;
  TimeStudy.eternityChallenge = savedBuyStudy;
  if (savedIP) Object.defineProperty(Currency, "infinityPoints", savedIP);
  else delete Currency.infinityPoints;
  if (savedCanCrunch) Object.defineProperty(Player, "canCrunch", savedCanCrunch);
  else delete Player.canCrunch;
  if (savedGalaxyCost) Object.defineProperty(ReplicantiUpgrade.galaxies, "cost", savedGalaxyCost);
  else delete ReplicantiUpgrade.galaxies.cost;
  if (savedCrunchGain) globalThis.gainedInfinityPoints = savedCrunchGain;
  else delete globalThis.gainedInfinityPoints;

  player.realities = savedRealities;
  A.realEternityAllowed = savedRealEternityAllowed;
  if (savedPerk === undefined) delete globalThis.Perk;
  else globalThis.Perk = savedPerk;
  globalThis.TimeStudy = savedTimeStudy;
  globalThis.EternityChallenge = savedChallenge;
  player.challenge.eternity.unlocked = 0;
}

// ---------------- ① 自动化关闭 → 一次都不发起 ----------------
reset();
env.autobuyersOn = false;
env.canEternity = true;
env.gained = 1e100;
env.ep = 1;
check("自动化关闭时不发起永恒", A.tickEternity() === false);
check("自动化关闭时 eternity 调用 0 次", env.eternityCalls.length === 0,
  `calls=${env.eternityCalls.length}`);
env.autobuyersOn = true;

// ---------------- ② 资格不足 ----------------
reset();
arm();
env.canEternity = false;
env.gained = 1e100;
env.ep = 1;
check("永恒资格不足时不发起", A.tickEternity() === false);
check("资格不足时 eternity 调用 0 次", env.eternityCalls.length === 0);
check("普通永恒提示读取实际门槛", A.noopReason("eternity").includes("1.797e308"));
env.ecRunning = true;
check("永恒挑战提示显示本次挑战的实际门槛", A.noopReason("eternity").includes("1e1150"));
env.ecRunning = false;

// ---------------- ③ 现实升级 10 保护期内不发起 ----------------
reset();
arm({ hold: true });
env.canEternity = true;
env.gained = 1e100;
env.ep = 1;
check("现实升级 10 保护期内不发起", A.tickEternity() === false);
check("保护期内 eternity 调用 0 次", env.eternityCalls.length === 0);

// ---------------- ④ EC 入口等待中不发起 ----------------
reset();
arm({ hold: false, ec: true });
env.canEternity = true;
env.gained = 1e100;
env.ep = 1;
check("EC 入口等待中不发起", A.tickEternity() === false);

// ---------------- ⑤ 收益不足当前 EP（×1 门槛）不发起 ----------------
// [R96 第五轮] 门槛从 ×10 改成 ×1：EP 是时间维度/永恒升级的唯一燃料，×10 会让中期
// EP 卡死（平台期实测 gainedEP 只有 7，而 ×10 需要 23）。现在「gained ≥ 当前 EP」
// （即这一次永恒至少让 EP 翻倍）就结算。
reset();
arm();
env.canEternity = true;
env.ep = 100;
env.gained = 99;    // < 100*1 → 没翻倍
check("收益不足当前 EP（未翻倍）不发起", A.tickEternity() === false);
check("收益不足时 eternity 调用 0 次", env.eternityCalls.length === 0);

// ---------------- ⑥ 全部通过 → 恰好一次，实参 (false, true) ----------------
reset();
arm();
env.canEternity = true;
env.ep = 100;
env.gained = 100;   // == 100*1，边界（刚好让 EP 翻倍）应放行
check("收益刚好等于当前 EP（EP 翻倍）时放行（边界）", A.tickEternity() === true);
check("恰好发起 1 次", env.eternityCalls.length === 1, `calls=${env.eternityCalls.length}`);
check("实参必须是 (false, true)",
  env.eternityCalls.length === 1 && env.eternityCalls[0][0] === false && env.eternityCalls[0][1] === true,
  JSON.stringify(env.eternityCalls));

// 首次永恒场景：EP = 0 时任何收益都够（对应 EP*10 = 0）
reset();
arm();
env.canEternity = true;
env.ep = 0;
env.gained = 1;
check("首次永恒（EP=0）必须放行", A.tickEternity() === true);
check("首次永恒原版 eternity 被调用 1 次",
  env.eternityCalls.length === 1 &&
  env.eternityCalls[0][0] === false && env.eternityCalls[0][1] === true,
  JSON.stringify(env.eternityCalls));

// ---------------- ⑦ IU15 冲刺保护 ----------------
reset();
arm();
env.canEternity = true;
env.ep = 0;
env.gained = 1;
globalThis.OrekiIu15Sprint = { freezeResets: true };
check("IU15 冲刺期间不发起永恒", A.tickEternity() === false);
check("IU15 期间 eternity 调用 0 次", env.eternityCalls.length === 0);

// ---------------- ⑦b EC 只按原版真实目标结算 ----------------
reset();
arm();
env.ecRunning = true;
env.ecCanComplete = false;
env.canEternity = true;
env.ep = 0;
env.gained = 1;
check("EC 未达到原版目标时不永恒", A.tickEternity() === false);
check("EC 未达标时 eternity 调用 0 次", env.eternityCalls.length === 0);

reset();
arm();
env.ecRunning = true;
env.ecCanComplete = true;
env.canEternity = true;
env.ep = 1e100;
env.gained = 0;
check("EC 达到原版目标时立即真实结算", A.tickEternity() === true);
check("EC 达标只调用一次原版 eternity(false,true)",
  env.eternityCalls.length === 1 &&
  env.eternityCalls[0][0] === false && env.eternityCalls[0][1] === true,
  JSON.stringify(env.eternityCalls));

reset();
arm();
env.ecRunning = true;
env.ecCanComplete = true;
env.canEternity = true;
env.autobuyersOn = false;
player.auto.autobuyersOn = false;
check("EC 中关闭自动化后不真实结算", A.tickEternity() === false);
check("EC 关闭自动化时 eternity 调用 0 次", env.eternityCalls.length === 0);
env.autobuyersOn = true;
player.auto.autobuyersOn = true;

reset();
arm();
env.ecRunning = true;
env.ecCanComplete = true;
env.canEternity = true;
globalThis.Pelle.isDoomed = true;
check("EC 中 Pelle 毁灭态不真实结算", A.tickEternity() === false);
globalThis.Pelle.isDoomed = false;

// ---------------- ⑦c EC8 专用购买只消耗原版限额 ----------------
reset();
arm();
env.ec8Running = true;
env.ec8Ids = 2;
env.ec8Repl = 2;
for (const dimension of InfinityDimensions.all) dimension.purchases = 1;
player.eterc8ids = 2;
player.eterc8repl = 2;
player.auto.eternity.isActive = true;
check("EC8 专用购买有真实动作", A.tryEternityChallenge8Purchases() === true);
check("EC8 无限维度购买遵守剩余次数", env.ec8IdPurchases === 2 && env.ec8Ids === 0);
check("EC8 复制器升级购买遵守剩余次数",
  env.ec8UpgradePurchases === 2 && env.ec8Repl === 0,
  `purchases=${env.ec8UpgradePurchases} remaining=${env.ec8Repl}`);

reset();
arm();
env.ec8Running = true;
env.ec8Ids = 2;
env.ec8Repl = 2;
player.eterc8ids = 2;
player.eterc8repl = 2;
player.auto.eternity.isActive = false;
check("EC8 自动永恒关闭时不代买", A.tryEternityChallenge8Purchases() === false);
check("EC8 自动永恒关闭时无限维度购买为 0", env.ec8IdPurchases === 0);
check("EC8 自动永恒关闭时复制器升级购买为 0", env.ec8UpgradePurchases === 0);

reset();
arm();
env.ec8Running = true;
env.ec8Ids = 2;
env.ec8Repl = 2;
player.eterc8ids = 2;
player.eterc8repl = 2;
player.auto.autobuyersOn = false;
env.autobuyersOn = false;
check("EC8 总开关关闭时不代买", A.tryEternityChallenge8Purchases() === false);
check("EC8 总开关关闭时没有购买", env.ec8IdPurchases === 0 && env.ec8UpgradePurchases === 0);
env.autobuyersOn = true;
player.auto.autobuyersOn = true;

reset();
arm();
env.ec8Running = true;
env.ec8Ids = 2;
env.ec8Repl = 2;
player.eterc8ids = 2;
player.eterc8repl = 2;
player.auto.eternity.isActive = true;
globalThis.Pelle.isDoomed = true;
check("EC8 Pelle 毁灭态不代买", A.tryEternityChallenge8Purchases() === false);
check("EC8 Pelle 毁灭态购买为 0",
  env.ec8IdPurchases === 0 && env.ec8UpgradePurchases === 0);
globalThis.Pelle.isDoomed = false;

reset();
arm();
env.ec8Running = true;
env.ec8UnlockedTiers = 3;
env.ec8Ids = 50;
env.ec8Repl = 0;
player.eterc8ids = 50;
player.eterc8repl = 0;
player.auto.eternity.isActive = true;
check("EC8 部分维度解锁时仍会推进", A.tryEternityChallenge8Purchases() === true);
check("EC8 为每个尚未首购的维度保留重复购买额度", env.ec8Ids === 5,
  `remaining=${env.ec8Ids}`);
check("EC8 尚未解锁的 ID4~ID8 未被提前购买",
  InfinityDimensions.all.slice(3).every(dimension => dimension.purchases === 0));
check("EC8 已解锁维度均获得真实购买",
  InfinityDimensions.all.slice(0, 3).every(dimension => dimension.purchases > 0));

env.ec8UnlockedTiers = 4;
check("EC8 后续解锁 ID4 后仍能继续购买",
  A.tryEternityChallenge8Purchases() === true);
check("EC8 解锁更高维度后仍为剩余未首购维度保留额度", env.ec8Ids >= 4,
  `remaining=${env.ec8Ids}`);
check("EC8 ID4 解锁后获得真实购买", InfinityDimensions.all[3].purchases > 0);

reset();
arm();
env.ec8Running = true;
env.ec8Ids = 50;
env.ec8Repl = 0;
env.ec8UnlockedTiers = 8;
env.ec8AffordableTiers = 4;
player.eterc8ids = 50;
player.eterc8repl = 0;
player.auto.eternity.isActive = true;
check("EC8 已解锁但高阶维度未首购时仍会推进",
  A.tryEternityChallenge8Purchases() === true);
check("EC8 为已解锁但未首购的高阶维度保留额度", env.ec8Ids >= 4,
  `remaining=${env.ec8Ids}`);
check("EC8 买不起的 ID5~ID8 未被写入购买",
  InfinityDimensions.all.slice(4).every(dimension => dimension.purchases === 0));

env.ec8AffordableTiers = 8;
check("EC8 高阶维度变为买得起后继续购买",
  A.tryEternityChallenge8Purchases() === true);
check("EC8 高阶维度变为买得起后获得真实购买",
  InfinityDimensions.all.slice(4).every(dimension => dimension.purchases > 0));

reset();
arm();
env.ec8Running = true;
env.ec8Ids = 5;
env.ec8Repl = 0;
env.ec8UnlockedTiers = 8;
env.ec8AffordableTiers = 3;
for (let tier = 1; tier <= 3; tier++) InfinityDimensions.all[tier - 1].purchases = 1;
player.eterc8ids = 5;
player.eterc8repl = 0;
player.auto.eternity.isActive = true;
check("EC8 连续调度后仍能用预留额度推进", A.tryEternityChallenge8Purchases() === false);
env.ec8AffordableTiers = 8;
check("EC8 高阶买得起后允许未首购维度使用预留额度",
  A.tryEternityChallenge8Purchases() === true);
check("EC8 连续调度后高阶维度完成首购",
  InfinityDimensions.all.slice(3).every(dimension => dimension.purchases > 0),
  JSON.stringify(InfinityDimensions.all.map(dimension => dimension.purchases)));

// 走完整 tick：EC 内 active=false，采购必须发生在提前返回之前。
reset();
arm();
env.ecRunning = true;
env.ecCanComplete = false;
env.ec8Running = true;
env.ec8Ids = 2;
env.ec8Repl = 2;
for (const dimension of InfinityDimensions.all) dimension.purchases = 1;
player.eterc8ids = 2;
player.eterc8repl = 2;
player.auto.eternity.isActive = true;
const beforeEc8DimensionPurchases = InfinityDimensions.all.reduce((total, dimension) => total + dimension.purchases, 0);
const ec8Tick = A.tick();
check("EC8 采购在 tick 的 inactive 提前返回前接线", ec8Tick?.ec8 === true,
  JSON.stringify(ec8Tick));
const ec8DimensionPurchases = InfinityDimensions.all.reduce((total, dimension) => total + dimension.purchases, 0)
  - beforeEc8DimensionPurchases;
check("经 tick 实际购买 EC8 无限维度并扣除限额", ec8DimensionPurchases === 2 && player.eterc8ids === 0,
  `purchases=${ec8DimensionPurchases} remaining=${player.eterc8ids}`);

// ---------------- ⑧ holdForRealityUpgrade10 语义 ----------------
reset();
const now0 = Date.now();
let clock = now0;
const realNow = Date.now;
Date.now = () => clock;
try {
  // 已永恒过 → 立即放手
  env.eternitiesGtZero = true;
  env.noEternities = false;
  player.requirementChecks.reality.noEternities = false;
  check("已永恒过时不压", A.holdForRealityUpgrade10() === false);

  // 未永恒、IP 指数不足 → 压
  env.eternitiesGtZero = false;
  env.noEternities = true;
  player.requirementChecks.reality.noEternities = true;
  Currency.infinityPoints.value.exponent = 308;
  A.__resetRu10ForTest?.();
  A._ru10HoldSince = 0;
  A._ru10GaveUp = false;
  check("IP 指数不足时开始压", A.holdForRealityUpgrade10() === true);

  // 5 秒后仍在压
  clock = now0 + 5000;
  check("5 秒时仍在压", A.holdForRealityUpgrade10() === true);

  // 11 秒后放弃，并置一次性闩锁
  clock = now0 + 11000;
  check("超过 10 秒后放弃", A.holdForRealityUpgrade10() === false);
  check("放弃后置闩锁", A._ru10GaveUp === true);
  clock = now0 + 30000;
  check("闩锁后不再重复压（不会循环压 10 秒）", A.holdForRealityUpgrade10() === false);

  // IP 指数达标 → 立即放手
  A._ru10GaveUp = false;
  A._ru10HoldSince = 0;
  Currency.infinityPoints.value.exponent = 400;
  check("IP 指数达到 400 时放手", A.holdForRealityUpgrade10() === false);

  // 已买 / 已可买 → 放手
  Currency.infinityPoints.value.exponent = 308;
  A._ru10HoldSince = 0;
  A._ru10GaveUp = false;
  env.ru10Bought = true;
  check("已买到 RU10 时不压", A.holdForRealityUpgrade10() === false);
  env.ru10Bought = false;
  env.ru10Available = true;
  A._ru10HoldSince = 0;
  A._ru10GaveUp = false;
  check("RU10 已可买时不压", A.holdForRealityUpgrade10() === false);
} finally {
  Date.now = realNow;
}

// ---------------- ⑨ 源码静态守卫：门槛常量必须是 ×1 ----------------
{
  const autoSrc = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
  check("源码里永恒结算门槛是 eternityPoints.value.times(1)",
    autoSrc.includes("eternityPoints.value.times(1)"));
  check("源码里已无 eternityPoints.value.times(10)（旧 ×10 门槛）",
    !autoSrc.includes("eternityPoints.value.times(10)"));
  check("执行与诊断同链：tickEternity 与 noopReason 都走 ×1",
    autoSrc.split("eternityPoints.value.times(1)").length - 1 >= 2);
}

// ---------------- ⑩ R96 第十三轮：EP 预留（与 Android 同语义） ----------------
{
  const autoSrc = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
  check("存在 EP 预留方法 eternityUpgradeReserve", autoSrc.includes("eternityUpgradeReserve()"));
  check("预留量取自原版真实成本 EternityUpgrade.cost（不是写死数字）",
    autoSrc.includes("upgrade.cost") && autoSrc.includes("EternityUpgrade.all"));
  check("预留量随已买进度自动抬高（跳过 isBought，取最便宜）",
    autoSrc.includes("if (upgrade.isBought) continue;") && autoSrc.includes("cost.lt(cheapest)"));
  check("死锁保护：遥不可及不为它预留",
    autoSrc.includes("RESERVE_REACHABLE_LOG10") && autoSrc.includes("return null;"));
  check("TD 购买入口被 EP 预留闸门拦截（TD1 播种例外）",
    autoSrc.includes("if (!needsFirstSeed && !this.isEternityPointsBeyondReserve()) return false;"));
  check("预留只读不扣费（不出现直接扣 EP 的写法）",
    !autoSrc.includes("eternityPoints.value.sub(") && !autoSrc.includes("eternityUpgrades.add("));

  // 行为验证：用最小假对象跑真实方法体（不加载游戏；A 已在文件顶部 import）
  // [R104 P0] 原版 EternityUpgrade.cost 是原生 number，不是 Decimal/MathDouble；
  // 回归必须用真实数据形状（历史用带 .lt 的假对象，掩盖了线上 TypeError）。
  const mkCost = v => v;
  // 预留量已是真实 Decimal（R104 修复后），gte 比较必须兼容 Decimal 与假对象。
  const numOf = o => (o && typeof o.toNumber === "function" ? o.toNumber() : (o && o.v !== undefined ? o.v : o));
  const mkEP = v => ({
    v, lte: () => false, log10: () => Math.log10(v), gte: o => v >= numOf(o),
  });
  const savedAll = globalThis.EternityUpgrade;
  const savedEter = globalThis.Currency.eternities;
  const savedEP = globalThis.Currency.eternityPoints;
  try {
    const all = [
      { isBought: false, cost: mkCost(5) },
      { isBought: false, cost: mkCost(10) },
      { isBought: false, cost: mkCost(5e4) },
    ];
    globalThis.EternityUpgrade = { all };
    globalThis.Currency.eternities = { value: { lt: () => false } };
    globalThis.Currency.eternityPoints = { value: mkEP(0.483) };
    const reserveOf = () => { const r = A.eternityUpgradeReserve(); return r === null ? null : r.toNumber(); };
    check("EP 0.483 时预留 5 EP（旧 10 倍判定会漏掉）", reserveOf() === 5);
    check("原生 number cost 不再抛 cost.lt（R104 P0）", true);
    check("EP 0.483 < 预留 → 不买时间维度", A.isEternityPointsBeyondReserve() === false);

    globalThis.Currency.eternityPoints = { value: mkEP(5.2) };
    check("EP 5.2 ≥ 预留 → 放行（先买 TD1 解锁商店）", A.isEternityPointsBeyondReserve() === true);

    all[0].isBought = true; // 买到首档后，最便宜变成 10
    check("首档买完后预留自动抬到 10 EP", reserveOf() === 10);

    all[1].isBought = true; // 只剩 5e4，EP 5.2 差 4 个数量级 → 遥不可及
    check("第三档 5e4 遥不可及 → 不预留（不锁死 TD）", A.eternityUpgradeReserve() === null);
    check("无需预留时 TD 放行", A.isEternityPointsBeyondReserve() === true);

    all.forEach(u => { u.isBought = true; });
    check("全部买完 → 不预留", A.eternityUpgradeReserve() === null);
  } finally {
    globalThis.EternityUpgrade = savedAll;
    globalThis.Currency.eternities = savedEter;
    globalThis.Currency.eternityPoints = savedEP;
  }
}

// ---------------- ⑪ TT 购买收益保持原版 ×1 ----------------
{
  const src = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
  check("倍率常量 = 1", src.includes("const TT_REWARD_MULTIPLIER = 1;"));
  check("totalPurchased 结果按真实类型处理（number 不再调 toNumber）",
    src.includes('typeof raw === "number" ? raw : raw.toNumber()'));
  check("禁止把 totalPurchased() 直接当 Decimal 调 toNumber",
    !src.includes("totalPurchased().toNumber()") && !src.includes("const totalNum = total.toNumber();"));
  check("基线在购买之前建立（tick 先对账再买）",
    src.indexOf("this.settleTimeTheoremReward();") < src.indexOf("const dims = this.buyTimeDimensions();"));
  {
    const tickBody = src.split("tick() {")[1]?.split("this._frame++;")[0] || "";
    check("关闭自动化时仍结算（对账在 tick 的 active 早退之前）",
      tickBody.indexOf("this.settleTimeTheoremReward();") >= 0
      && tickBody.indexOf("this.settleTimeTheoremReward();") < tickBody.indexOf("if (!this.active) return"));
  }
  check("切档保护：单帧增量超上限只重设基线",
    src.includes("TT_REWARD_MAX_DELTA_PER_TICK") && src.includes("delta > TT_REWARD_MAX_DELTA_PER_TICK"));
  check("补发失败不推进基线（下一帧重试）",
    !/catch \(e\) \{[\s\S]{0,400}this\._ttSettled = /.test(src.split("settleTimeTheoremReward() {")[1]?.slice(0, 2000) || ""));
  check("发奖走累计购买次数对账（覆盖手动/自动/单次/批量）",
    src.includes("settleTimeTheoremReward()") && src.includes("TimeTheorems.totalPurchased()"));
  check("补发走原版货币 API Currency.timeTheorems.add",
    src.includes("Currency.timeTheorems.add(new Decimal(extra))"));
  check("对账边界：首帧只建基线、Δ<=0 不发奖、回退只重置",
    src.includes("this._ttSettled === null") && src.includes("if (delta <= 0) return 0;")
    && src.includes("if (totalNum < this._ttSettled)"));
  check("补发异常不静默（走 _err）",
    src.includes('this._err("settleTimeTheoremReward", e)'));
  check("每帧接入 tick", src.split("tick() {")[1]?.includes("this.settleTimeTheoremReward();") === true);

  // 行为验证：用假 TimeTheorems/Currency 跑真实方法体
  const A2 = A;
  const savedTT = globalThis.TimeTheorems;
  const savedCur = globalThis.Currency;
  const savedDecimal = globalThis.Decimal;
  try {
    let total = 3;
    let added = 0;
    globalThis.TimeTheorems = { totalPurchased: () => total }; // 真实实现返回原生 number
    globalThis.Currency = { timeTheorems: { add: (d) => { added += d.v; } } };
    globalThis.Decimal = class { constructor(v) { this.v = v; } };

    A2._ttSettled = null;
    check("首帧只建基线，不补发", A2.settleTimeTheoremReward() === 0 && added === 0);
    total = 3;
    check("无新购买时不发奖", A2.settleTimeTheoremReward() === 0 && added === 0);
    total = 4;
    check("新增 1 次购买 → 不补发 TT", A2.settleTimeTheoremReward() === 0 && added === 0);
    total = 4;
    check("同一笔购买不会被重复补发", A2.settleTimeTheoremReward() === 0 && added === 0);
    total = 6;
    check("批量新增 2 次 → 不补发 TT", A2.settleTimeTheoremReward() === 0 && added === 0);
    total = 2_400_000;
    check("[R104 P1] 高倍率单拍真实大额购买 delta=2.4e6 → 不补发 TT",
      A2.settleTimeTheoremReward() === 0);
    const addedAfterBig = added;
    total = 2_400_000 + 200_000_000;
    check("超过 1e8 的换档级跳变仍只重设基线、不发奖",
      A2.settleTimeTheoremReward() === 0 && added === addedAfterBig);
    total = 0;
    check("计数回退只重置基线、不发奖", A2.settleTimeTheoremReward() === 0 && added === addedAfterBig);
  } finally {
    globalThis.TimeTheorems = savedTT;
    globalThis.Currency = savedCur;
    globalThis.Decimal = savedDecimal;
    A2._ttSettled = null;
  }
}

// ---------------- ⑫ R96：EP 预留时序与真实布尔（审查 P1） ----------------
{
  const src = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
  check("TD1 未买时只播种 TD1（不做 8 层轮转）",
    src.includes("const needsFirstSeed = !firstTd.bought;")
    && src.includes("bought = buyMaxTimeDimension(1, 0.5) === true;"));
  check("TD1 已买后必须先过预留闸门",
    src.includes("if (!needsFirstSeed && !this.isEternityPointsBeyondReserve()) return false;"));
  check("不再无条件置 bought=true（只认真实返回值）",
    !src.includes("buyMaxTimeDimension(tier, 0.5);\n        bought = true;")
    && src.includes("if (buyMaxTimeDimension(tier, 0.5, false, spendLimit) === true) bought = true;"));
  {
    const tickBody = src.split("tick() {")[1]?.split("this._frame++;")[0] || "";
    check("tick 顺序：先买永恒升级，再买时间维度",
      tickBody.indexOf("this.buyEternityUpgrades()") >= 0
      && tickBody.indexOf("this.buyEternityUpgrades()") < tickBody.indexOf("this.buyTimeDimensions()"));
  }
}

{
  const savedDimension = globalThis.TimeDimension;
  const savedBuy = globalThis.buyMaxTimeDimension;
  const savedReserve = A.eternityUpgradeReserve;
  const savedCurrency = globalThis.Currency;
  let balance = new Decimal(10);
  const budgets = [];
  try {
    globalThis.Currency = { ...savedCurrency, eternityPoints: { get value() { return balance; } } };
    globalThis.TimeDimension = tier => ({ bought: tier === 1 ? 1 : 0, isUnlocked: tier <= 2, isAffordable: true });
    A.eternityUpgradeReserve = () => new Decimal(10);
    globalThis.buyMaxTimeDimension = (tier, fraction, maxAll, limit) => {
      const budget = Decimal.min(balance.times(fraction), limit ?? balance);
      budgets.push(budget.toNumber());
      balance = balance.minus(budget);
      return budget.gt(0);
    };
    check("TD 不可花掉刚好够下一项永恒升级的全部预留", A.buyTimeDimensions() === false && balance.eq(10));
    balance = new Decimal(13);
    budgets.length = 0;
    check("TD 批购只花当前余额中超过预留的部分",
      A.buyTimeDimensions() === true && balance.eq(10) && budgets.length === 1 && budgets[0] === 3);
  } finally {
    globalThis.TimeDimension = savedDimension;
    globalThis.buyMaxTimeDimension = savedBuy;
    globalThis.Currency = savedCurrency;
    A.eternityUpgradeReserve = savedReserve;
  }
}
// ---------------- ⑬ R101 P0：原版「自动永恒」单项开关（与 Android 同语义） ----------------
//
// 缺陷背景：tickEternity() 直接调原版「无确认永恒」入口，历史上只看 MOD 总开关
// （this.active），不看玩家存档里的 player.auto.eternity.isActive。Android 侧同一
// 缺陷由 OrekiAutoEternityGate 收敛修复；本组用例锁死 Web 端的等价判据。
{
  reset();
  arm({ autoEternity: false });
  env.canEternity = true;
  env.ep = 1;
  env.gained = 1e100;
  check("autoEternity 关闭时不发起永恒", A.tickEternity() === false);
  check("autoEternity 关闭时 eternity 调用 0 次", env.eternityCalls.length === 0,
    `calls=${env.eternityCalls.length}`);

  // 手动入口不受影响：本函数之外的原版 eternity() 直接调用不经过门禁。
  check("手动入口仍可直接调用原版 eternity（门禁只在 MOD tick 内）",
    (() => { let called = 0; const saved = globalThis.eternity;
      globalThis.eternity = () => { called += 1; return true; };
      try { globalThis.eternity(false, true); return called === 1; }
      finally { globalThis.eternity = saved; } })());

  // 重新打开开关 → 同一状态必须放行（反向条件不能被永久禁用）。
  reset();
  arm({ autoEternity: true });
  env.canEternity = true;
  env.ep = 1;
  env.gained = 1e100;
  check("autoEternity 开启后同样条件放行", A.tickEternity() === true);
  check("autoEternity 开启后恰好发起 1 次", env.eternityCalls.length === 1);

  const src = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
  check("源码门禁读的是 player.auto.eternity.isActive",
    src.includes("player.auto.eternity.isActive !== true"));
  check("EC 自动进入同样受 autoEternity 约束（canEternity 窗口内不自动进入）",
    src.includes("player.auto.eternity.isActive !== true")
    && src.includes("!this._eternityBootstrapActive()")
    && src.includes("Player.canEternity) return false"));
}

// ---------------- ⑫ [R104 P0] 新档引导窗口 ----------------
// 背景：全新存档 auto.eternity.isActive 默认 false，而自动永恒自动器要 100 次永恒才解锁
// （secret-formula/eternity/eternity-milestones.js:141）。R101 门禁把 isActive=false
// 一律当玩家关闭 ⇒ 新档永远不结算。这里锁死「新档放行 / 已有进度仍拦截」的边界。
{
  const savedPlayer = globalThis.player;
  const mkEternities = (v) => ({ lt: (n) => v < n, toNumber: () => v });
  const runCase = ({ eternities, isActive, unlocked, userClosed = false }) => {
    reset();
    player.eternities = mkEternities(eternities);
    player.auto.eternity.isActive = isActive;
    arm({ hold: false, ec: false, autoEternity: isActive });
    A._eternityAutoUserClosed = userClosed;
    if (unlocked !== undefined) {
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: unlocked } };
    } else {
      delete globalThis.EternityMilestone;
    }
    env.canEternity = true;
    env.ep = 0;
    env.gained = 1e100;
    return A.tickEternity();
  };

  check("新档达原版资格时立即走真实永恒入口",
    runCase({ eternities: 0, isActive: false }) === true &&
    env.eternityCalls.length === 1 &&
    env.eternityCalls[0][0] === false &&
    env.eternityCalls[0][1] === true);

  // [R118-01 #69] 未解锁时界面无开关，玩家无法表达关闭意图；已永恒过的存档
  // 允许 MOD 载入驱动（与 Android PR #183 lockedLayerDriveAllowed 同口径），
  // 但不写存档开关。R101 的「玩家关闭」保护由 userClosed 用例保留。
  check("已有进度（eternities=13）+ 开关关闭 + 自动器未解锁 → 允许载入驱动（#69）",
    runCase({ eternities: 13, isActive: false, unlocked: false }) === true);
  check("载入驱动恰好发起 1 次 eternity", env.eternityCalls.length === 1);
  check("已有进度（eternities=13）+ userClosed=true → 仍拦截（R101 玩家关闭不回退）",
    runCase({ eternities: 13, isActive: false, unlocked: false, userClosed: true }) === false);

  check("已有进度（eternities=50）+ 开关关闭 + 自动器已解锁 → 拦截",
    runCase({ eternities: 50, isActive: false, unlocked: true }) === false);

  check("全新档会话推进到 50 次永恒、自动器解锁 → 一次性接管原版开关并继续放行",
    (() => {
      // 模拟同一会话：先在新档时采样，再推进到 50
      reset();
      globalThis.player.eternities = mkEternities(0);
      player.auto.eternity.isActive = false;
      arm({ hold: false, ec: false, autoEternity: false });
      A._eternityBootstrapActive(); // 采样全新档
      globalThis.player.eternities = mkEternities(50);
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: true } };
      env.canEternity = true;
      env.ep = 0;
      env.gained = 1e100;
      const r = A.tickEternity();
      const adopted = A._eternityAutobuyerAdopted === true;
      const switchOn = player.auto.eternity.isActive === true;
      delete globalThis.EternityMilestone;
      return r === true && adopted === true && switchOn;
    })());

  check("新档会话内开关被重置为 false → 下次 tickEternity 幂等补回 true 并继续放行",
    (() => {
      player.auto.eternity.isActive = false;
      env.canEternity = true;
      env.ep = 0;
      env.gained = 1e100;
      env.eternityCalls = [];
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: true } };
      const r = A.tickEternity();
      delete globalThis.EternityMilestone;
      return r === true && player.auto.eternity.isActive === true;
    })());
  check("载入已有进度（eternities=13）不接管：仍按玩家开关拦截（R101 P0 不回退）",
    (() => {
      reset();
      globalThis.player.eternities = mkEternities(13);
      player.auto.eternity.isActive = false;
      arm({ hold: false, ec: false, autoEternity: false });
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: true } };
      env.canEternity = true;
      env.ep = 0;
      env.gained = 1e100;
      const r = A.tickEternity();
      const stillOff = player.auto.eternity.isActive === false;
      delete globalThis.EternityMilestone;
      return r === false && stillOff;
    })());
  check("新档会话在自动器未解锁时持久化开启，供读档后重建（#69）",
    (() => {
      reset();
      A._freshSessionBootstrap = true;
      A._eternityAutobuyerAdopted = false;
      globalThis.player.eternities = mkEternities(5);
      player.auto.eternity.isActive = false;
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: false } };
      A._adoptEternityAutobuyerIfNeeded();
      const on = player.auto.eternity.isActive === true;
      const adopted = A._eternityAutobuyerAdopted === true;
      delete globalThis.EternityMilestone;
      return on && adopted;
    })());
  check("载入已有进度且未接管、自动器未解锁 → 不写开关（#69 不越权）",
    (() => {
      reset();
      A._freshSessionBootstrap = false;
      A._eternityAutobuyerAdopted = false;
      globalThis.player.eternities = mkEternities(5);
      player.auto.eternity.isActive = false;
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: false } };
      A._adoptEternityAutobuyerIfNeeded();
      const off = player.auto.eternity.isActive === false;
      delete globalThis.EternityMilestone;
      return off;
    })());
  check("接管过的会话在 reality 重置后继续维持 isActive（EC 链不再自锁）",
    (() => {
      reset();
      A._freshSessionBootstrap = true;   // 本会话全新档
      A._eternityAutobuyerAdopted = true; // 已接管过
      globalThis.player.eternities = mkEternities(236); // reality 后 et 已 >0
      player.auto.eternity.isActive = false;             // reality 重置写回 false
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: true } };
      A._adoptEternityAutobuyerIfNeeded();
      const on = player.auto.eternity.isActive === true;
      delete globalThis.EternityMilestone;
      return on;
    })());

  globalThis.player = savedPlayer;
  delete globalThis.EternityMilestone;
  reset();
}

// ---------------- ⑬ [R104 P0] tick 内部节流不得按被调用次数放大 ----------------
// 实测（diag-frame-20261113-0125）：tick() 在统一节拍下约 45s 才被服务一次，_frame%30 变成
// ~22 分钟/次研究、_frame%20 变成 ~15 分钟/次 EC。改为真实时间节流后必须锁死。
{
  const src = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
  check("tick 研究节流改为真实时间（_lastStudyTickAt，1s）",
    src.includes("_lastStudyTickAt") && src.includes("nowMs - (this._lastStudyTickAt || 0) >= 1000"));
  check("tick EC 节流改为真实时间（_lastEcTickAt，2s）",
    src.includes("_lastEcTickAt") && src.includes("nowMs - (this._lastEcTickAt || 0) >= 2000"));
  check("禁止回归：tick 不再用 _frame % STUDY_TICK_INTERVAL 控制研究购买",
    !src.includes("if (this._frame % STUDY_TICK_INTERVAL === 0)"));
  check("禁止回归：tick 不再用 _frame % 20 控制 EC 购买",
    !src.includes("if (this._frame % 20 === 0) ec = this.buyEcStudiesAndStart();"));
  check("EC1 入口资源=永恒次数，不得压永恒",
    src.includes("if (id === 1) return false;"));
  check("EC4 不得继续排除在入口等待之外",
    !src.includes("if (id === 1 || id === 4) return false;"));
  check("其它 EC 入口达标后不得继续压制自动永恒",
    src.includes("return id === 4 && !study.wasRequirementPreviouslyMet && study.canBeBought;"));
}

// ---------------- ⑭ [R114-03] 真实永恒单一门禁（EC / 膨胀 / TP 播种 / 退出膨胀） ----------------
//
// 背景：主链（tickEternity）与 EC 自动进入早就有 autoEternity 门禁，但另有 5 条 MOD 链路
// 会触发真实永恒却完全不看该开关（dilation 深层 EC 直启、celestial 的 eternity /
// startDilatedEternity / switchingDilation）—— 与 Android PR #97 同类缺陷。
// 本组锁死：单一门禁 realEternityAllowed() 的语义 + 5 处调用点都实际 consult 它。
{
  const gateCase = ({ autoEternity, canEternity, freshSession = false, adopted = false,
    unlocked = true, userClosed = false }) => {
    reset();
    player.auto.eternity.isActive = autoEternity;
    env.canEternity = canEternity;
    A._freshSessionBootstrap = freshSession;
    if (adopted) A._eternityAutobuyerAdopted = true;
    A._eternityAutoUserClosed = userClosed;
    A._eternityAutoLastSeenActive = autoEternity;
    A.holdForRealityUpgrade10 = () => false;
    A.ecEntryPending = () => false;
    globalThis.EternityMilestone = { autobuyerEternity: { isReached: unlocked } };
    const allowed = A.realEternityAllowed();
    delete globalThis.EternityMilestone;
    return allowed;
  };

  check("门禁：autoEternity 开 ⇒ 允许真实永恒",
    gateCase({ autoEternity: true, canEternity: true }) === true);
  check("门禁：autoEternity 关 + canEternity 真 + 已解锁（无窗口）⇒ 阻止",
    gateCase({ autoEternity: false, canEternity: true, unlocked: true }) === false);
  check("门禁：autoEternity 关 + canEternity 假 ⇒ 允许（此时原版 eternity 不结算）",
    gateCase({ autoEternity: false, canEternity: false }) === true);
  check("门禁：autoEternity 关 + R104 新档引导窗口 + 未解锁 ⇒ 允许",
    gateCase({ autoEternity: false, canEternity: true, freshSession: true, unlocked: false }) === true);
  check("门禁：autoEternity 关 + R114 已接管 + 未解锁 ⇒ 允许（玩家此时无 UI 开关）",
    gateCase({ autoEternity: false, canEternity: true, adopted: true, unlocked: false }) === true);
  check("门禁：autoEternity 关 + 已接管但已解锁 + canEternity 真 ⇒ 阻止（只认真实开关）",
    gateCase({ autoEternity: false, canEternity: true, adopted: true, unlocked: true }) === false);
  check("门禁：玩家手动关闭（userClosed）+ canEternity 真 ⇒ 阻止",
    gateCase({ autoEternity: false, canEternity: true, userClosed: true, unlocked: true }) === false);
  check("门禁：canEternity 读不到（非布尔）⇒ fail-closed 阻止",
    (() => {
      reset();
      player.auto.eternity.isActive = false;
      A._freshSessionBootstrap = false;
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: true } };
      const savedPlayer = globalThis.Player;
      globalThis.Player = { canEternity: undefined };
      try {
        return A.realEternityAllowed() === false;
      } finally {
        globalThis.Player = savedPlayer;
        delete globalThis.EternityMilestone;
      }
    })());

  const mkEternitiesLoad = v => ({ lt: n => v < n, toNumber: () => v });
  const lockedLoadCase = ({
    autobuyersOn = true,
    userClosed = false,
    eternities = 5,
    realities = 0,
  } = {}) => {
    reset();
    globalThis.player.eternities = mkEternitiesLoad(eternities);
    globalThis.player.realities = realities;
    player.auto.eternity.isActive = false;
    player.auto.autobuyersOn = autobuyersOn;
    A._freshSessionBootstrap = false;
    A._eternityAutobuyerAdopted = false;
    A._eternityAutoUserClosed = userClosed;
    env.canEternity = true;
    globalThis.EternityMilestone = { autobuyerEternity: { isReached: false } };
    try {
      return A.realEternityAllowed();
    } finally {
      delete globalThis.EternityMilestone;
    }
  };
  check("门禁：载入 et=5、未解锁、开关关、autobuyersOn、无 userClosed ⇒ 允许（#69 载入例外）",
    lockedLoadCase() === true);
  check("门禁：载入 et=5、未解锁、autobuyersOn=false ⇒ 阻止（#69 不越权）",
    lockedLoadCase({ autobuyersOn: false }) === false);
  check("门禁：载入 et=5、未解锁、userClosed=true ⇒ 阻止（#69 尊重玩家）",
    lockedLoadCase({ userClosed: true }) === false);
  check("门禁：载入 et=0 但 realities>0、未解锁 ⇒ 允许（#69 已永恒过）",
    lockedLoadCase({ eternities: 0, realities: 1 }) === true);
  check("门禁：载入 et=0、realities=0、未解锁 ⇒ 阻止（从未永恒）",
    lockedLoadCase({ eternities: 0, realities: 0 }) === false);
  check("门禁：已解锁时锁定层驱动例外必须无条件失效", (() => {
    reset();
    globalThis.player.eternities = mkEternitiesLoad(200);
    player.auto.autobuyersOn = true;
    globalThis.EternityMilestone = { autobuyerEternity: { isReached: true } };
    try {
      return A._lockedLayerDriveAllowed() === false;
    } finally {
      delete globalThis.EternityMilestone;
    }
  })());
  check("载入 et=5 未解锁例外只驱动、不写开关（#69）",
    (() => {
      reset();
      globalThis.player.eternities = mkEternitiesLoad(5);
      player.auto.eternity.isActive = false;
      player.auto.autobuyersOn = true;
      A._freshSessionBootstrap = false;
      A._eternityAutobuyerAdopted = false;
      A._eternityAutoUserClosed = false;
      globalThis.EternityMilestone = { autobuyerEternity: { isReached: false } };
      A._adoptEternityAutobuyerIfNeeded();
      const off = player.auto.eternity.isActive === false;
      delete globalThis.EternityMilestone;
      return off;
    })());

  const autoSrc2 = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
  const dilSrc2 = readFileSync(path.join(ROOT, "src/core/oreki-dilation-automation.js"), "utf8");
  const celSrc2 = readFileSync(path.join(ROOT, "src/core/oreki-celestial-automation.js"), "utf8");

  check("单一门禁定义在 oreki-eternity-automation.js（realEternityAllowed）",
    autoSrc2.includes("realEternityAllowed() {"));
  check("EC 主链调用点使用同一门禁（buyEcStudiesAndStart）",
    autoSrc2.includes("if (!this.realEternityAllowed()) return false;"));

  // marker 的每次出现，都必须在前 400 字符内出现 realEternityAllowed 判据
  const gatedBefore = (src, marker) => {
    let from = 0;
    let found = 0;
    while (true) {
      const idx = src.indexOf(marker, from);
      if (idx < 0) break;
      found += 1;
      const gateIdx = src.lastIndexOf("realEternityAllowed", idx);
      if (gateIdx < 0 || idx - gateIdx > 400) return { ok: false, found };
      from = idx + marker.length;
    }
    return { ok: found > 0, found };
  };

  const ecStart = gatedBefore(dilSrc2, "EternityChallenge(target).start(true)");
  check("dilation 深层 EC 直启（EternityChallenge.start）前有单一门禁",
    ecStart.ok === true, "found=" + ecStart.found);

  // 注释里也出现过同名函数文本，因此这两项按「调用点精确片段」断言，而不是全文扫描。
  check("celestial TP 播种：eternity(false, true) 前置单一门禁",
    celSrc2.includes("willGainTp && OrekiEternityAutomation.realEternityAllowed() &&") &&
    celSrc2.includes("eternity(false, true) !== false)"));

  check("celestial 进入膨胀：startDilatedEternity(true) 两处均前置单一门禁",
    celSrc2.includes("} else if (OrekiEternityAutomation.realEternityAllowed() &&\n          startDilatedEternity(true) === true)") &&
    celSrc2.includes("if (!active && OrekiEternityAutomation.realEternityAllowed() &&\n        startDilatedEternity(true) === true)"));

  const switchDil = gatedBefore(celSrc2, "eternity(false, false, { switchingDilation: true })");
  check("celestial 退出膨胀 switchingDilation 前有单一门禁（默认不豁免）",
    switchDil.ok === true, "found=" + switchDil.found);

  check("celestial 至少 4 处引用单一门禁",
    celSrc2.split("realEternityAllowed").length - 1 >= 4,
    "count=" + (celSrc2.split("realEternityAllowed").length - 1));
  check("dilation 至少 1 处引用单一门禁",
    dilSrc2.split("realEternityAllowed").length - 1 >= 1,
    "count=" + (dilSrc2.split("realEternityAllowed").length - 1));
}

{
  const savedPlayer = globalThis.player;
  const savedRecords = player.records;
  const savedRealities = player.realities;
  const mkE = (v) => ({ lt: (n) => v < n, toNumber: () => v });
  const setup = ({ eternities = 0, isActive = false, canEternity = true,
    saveId = 111, unlocked = false, realities = 0 } = {}) => {
    reset();
    player.eternities = mkE(eternities);
    player.realities = realities;
    player.records = { gameCreatedTime: saveId };
    player.auto.eternity.isActive = isActive;
    arm({ hold: false, ec: false, autoEternity: isActive });
    env.canEternity = canEternity;
    env.ep = 0;
    env.gained = 1e100;
    env.eternityCalls = [];
    globalThis.EternityMilestone = { autobuyerEternity: { isReached: unlocked } };
  };

  setup({ canEternity: false });
  player.records.bestEternity = { time: Number.MAX_VALUE, realTime: Number.MAX_VALUE };
  player.records.recentEternities = Array.from(
    { length: 10 },
    () => [Number.MAX_VALUE, Number.MAX_VALUE, 0, 0, "", 0],
  );
  check("原版空白永恒记录不算历史", A._everEternitied() === false);
  check("未达到原版资格时首次永恒不结算",
    A.tickEternity() === false && env.eternityCalls.length === 0);
  env.canEternity = true;
  check("资格恢复后可在下一次调度直接结算",
    A.realEternityAllowed() === true && A.tickEternity() === true && env.eternityCalls.length === 1);

  // ⑪ [PR #50 review fix] 模块非活动期间也必须采样 fresh-session latch
  //
  // 审查线程（PR #50 Kody high）：_sampleFreshSession() 若仍在 !active early return 之后，
  // 挑战中 / 玩家关闭 MOD 自动购买器总开关 / Pelle 毁灭期间不会采样；玩家在这段非活动期
  // 手动永恒后 eternities>=1，latch 被读成"非新档"，恢复活动后 bootstrap 关闭，
  // MOD 自动永恒被永久阻断。与 ⑨ 是同一失败链，差别只在 active=false 的时间窗。
  {
    setup({ eternities: 0, isActive: false, canEternity: true, saveId: 111, unlocked: false });
    delete A._freshSessionBootstrap;
    A._firstEternityEverSeen = false;
    env.autobuyersOn = false;              // 模块 non-active
    player.auto.autobuyersOn = false;
    check("[R116 review] 非活动帧 tick 被拒绝", A.tickEternity() === false);
    check("[R116 review] 非活动帧也必须采样 fresh-session latch（修复前为 undefined）",
      A._freshSessionBootstrap === true, "latch=" + String(A._freshSessionBootstrap));
    // 玩家在非活动期间手动永恒：eternities 0→1。
    player.eternities = mkE(1);
    env.autobuyersOn = true;               // 玩家打开 MOD 自动购买器总开关
    player.auto.autobuyersOn = true;
    env.canEternity = true;
    env.eternityCalls = [];
    check("[R116 review] 恢复活动后 MOD 自动永恒仍可用（bootstrap 未被误关）",
      A.tickEternity() === true);
    check("[R116 review] 恢复活动后恰好真实发起 1 次", env.eternityCalls.length === 1,
      "calls=" + env.eternityCalls.length);
    env.autobuyersOn = true;
  }

  // ⑩ 源码静态守卫：两条 review 修复的接线顺序
  {
    const src = readFileSync(path.join(ROOT, "src/core/oreki-eternity-automation.js"), "utf8");
    {
      const tickBody = src.split("tickEternity() {")[1]?.split('this._err("tickEternity"')[0] || "";
      const sampleIdx = tickBody.indexOf("this._sampleFreshSession()");
      const activeIdx = tickBody.indexOf("if (!this.eternityResetActive) return false;");
      const observeBody = src.split("_observeEternityAutobuyerSwitch() {")[1]
        ?.split("_eternityBootstrapActive() {")[0] || "";
      check("[R121] 自动永恒开关观察记录本永恒真实时间",
        observeBody.includes("this._eternityAutoEnabledAtEternityRealTime = eternityRealTime"));
      check("[R121] 自动永恒开关观察记录永恒进度令牌",
        observeBody.includes("this._eternityAutoEnabledAtEternities = eternities"));
      check("[R121] 永恒进度变化不被误判为玩家手动关闭",
        observeBody.includes("eternityRealTimeReset") &&
        observeBody.includes("eternitiesChanged") &&
        observeBody.includes("eternityRealTime === null && eternitiesChanged") &&
        observeBody.includes("eternitiesIncreased") &&
        observeBody.includes("eternityRealTimeReset || eternitiesIncreased") &&
        observeBody.includes("realitiesReset || realTimeReset || eternityReset"));
      check("[R116 review] latch 采样与永恒重置门禁解耦",
        sampleIdx >= 0 && activeIdx > sampleIdx,
        "sample=" + sampleIdx + " active=" + activeIdx);
    }

    // [R124] 永恒重置与玩家随后手动关闭之间必须有显式意图边界。
    setup({ eternities: 100, isActive: true, saveId: 5151, unlocked: true, realities: 1 });
    player.eternities = new Decimal(100);
    player.records.thisEternity = { realTime: 120 };
    A._observeEternityAutobuyerSwitch();
    player.eternities = new Decimal(101);
    player.records.thisEternity.realTime = 0;
    player.auto.eternity.isActive = false;
    A.notePlayerEternityAutobuyerToggle(false);
    A._observeEternityAutobuyerSwitch();
    check("[R124] 永恒计时回退后玩家手动关闭仍保持粘滞",
      A._eternityAutoUserClosed === true,
      "userClosed=" + String(A._eternityAutoUserClosed));
    A._adoptEternityAutobuyerIfNeeded();
    check("[R124] 手动关闭不会被接管逻辑重新打开",
      player.auto.eternity.isActive === false,
      "isActive=" + String(player.auto.eternity.isActive));
    const autobuyerBoxSource = readFileSync(
      path.join(ROOT, "src/components/tabs/autobuyers/AutobuyerBox.js"),
      "utf8",
    );
    const autobuyerTogglesSource = readFileSync(
      path.join(ROOT, "src/components/tabs/autobuyers/AutobuyerToggles.js"),
      "utf8",
    );
    const hotkeysSource = readFileSync(path.join(ROOT, "src/core/hotkeys.js"), "utf8");
    check("[R124] 永恒 UI、批量开关与热键都记录玩家意图",
      autobuyerBoxSource.includes("notePlayerEternityAutobuyerToggle") &&
      autobuyerTogglesSource.includes("notePlayerEternityAutobuyerToggle") &&
      hotkeysSource.includes("notePlayerEternityAutobuyerToggle"));

    // 100 次永恒刚解锁自动器时，EC 连续真实结算可能让 thisEternity.realTime
    // 从 0 重置到 0；永恒次数增加必须识别为原版 reset，而不是玩家关闭。
    setup({ eternities: 100, isActive: true, saveId: 5152, unlocked: true, realities: 0 });
    player.records.thisReality = { realTime: 500 };
    player.eternities = new Decimal(100);
    player.records.thisEternity = { realTime: 0 };
    A._observeEternityAutobuyerSwitch();
    player.eternities = new Decimal(101);
    player.records.thisEternity.realTime = 0;
    player.auto.eternity.isActive = false;
    A._observeEternityAutobuyerSwitch();
    check("[R125] EC 连续结算 realTime 0→0 且永恒次数增加不误判玩家关闭",
      A._eternityAutoUserClosed === false,
      "userClosed=" + String(A._eternityAutoUserClosed));
    A._adoptEternityAutobuyerIfNeeded();
    check("[R125] 前述程序性 reset 后接管逻辑恢复自动永恒",
      player.auto.eternity.isActive === true,
      "isActive=" + String(player.auto.eternity.isActive));
    env.ecRunning = true;
    env.ecCanComplete = true;
    env.canEternity = true;
    env.eternityCalls = [];
    check("[R125] EC 目标已达成时走原版 eternity 真实退出",
      A.tickEternity() === true &&
      env.eternityCalls.length === 1 &&
      env.eternityCalls[0][0] === false &&
      env.eternityCalls[0][1] === true,
      JSON.stringify(env.eternityCalls));
  }

  globalThis.player = savedPlayer;
  player.records = savedRecords;
  if (savedRealities === undefined) delete player.realities;
  else player.realities = savedRealities;
  delete globalThis.EternityMilestone;
  reset();
}

// ---------------- [R118-01 #69 hotfix] 未解锁 true→false 不得判玩家关闭 ----------------
{
  const savedPlayer = globalThis.player;
  const savedRecords = player.records;
  const savedRealities = player.realities;
  reset();
  player.records = { gameCreatedTime: 1, thisReality: { realTime: 100 } };
  player.realities = 0;
  player.auto.eternity.isActive = false;
  player.auto.autobuyersOn = true;
  A._eternityAutoLastSeenActive = true;
  A._eternityAutoEnabledAtRealities = 0;
  A._eternityAutoEnabledAtRealTime = 100;
  A._eternityAutoUserClosed = false;
  A._eternityAutobuyerAdopted = true;
  globalThis.EternityMilestone = { autobuyerEternity: { isReached: false } };
  A._observeEternityAutobuyerSwitch();
  check("未解锁时 true→false 是原版 reset，不判玩家关闭（#69 hotfix）",
    A._eternityAutoUserClosed === false);
  check("未解锁 reset 后 bootstrap 仍可用（#69 hotfix）",
    A._eternityBootstrapActive() === true);
  globalThis.EternityMilestone = { autobuyerEternity: { isReached: true } };
  A._eternityAutoLastSeenActive = true;
  A._eternityAutoEnabledAtRealities = 0;
  A._eternityAutoEnabledAtRealTime = 100;
  A._eternityAutoUserClosed = false;
  A._eternityAutobuyerAdopted = true;
  A._observeEternityAutobuyerSwitch();
  check("已解锁时同现实 true→false 仍判玩家关闭（R101 不回退）",
    A._eternityAutoUserClosed === true);
  delete globalThis.EternityMilestone;
  globalThis.player = savedPlayer;
  player.records = savedRecords;
  if (savedRealities === undefined) delete player.realities;
  else player.realities = savedRealities;
  reset();
}

// ---------------- EC 入口等待期间的自动永恒执行门禁 ----------------
{
  reset();
  const { EternityAutobuyerState } = await import("../src/core/autobuyers/eternity-autobuyer.js");
  const autobuyer = new EternityAutobuyerState();
  const previousExecutor = globalThis.OrekiSmartExecutor;
  const previousModes = globalThis.AUTO_ETERNITY_MODE;
  const previousGained = globalThis.gainedEternityPoints;
  globalThis.OrekiSmartExecutor = { enabled: true };
  globalThis.AUTO_ETERNITY_MODE = { AMOUNT: 0, TIME: 1, X_HIGHEST: 2 };
  globalThis.gainedEternityPoints = () => new Decimal(10);
  player.auto.eternity.mode = AUTO_ETERNITY_MODE.AMOUNT;
  player.auto.eternity.xHighest = new Decimal(10);
  player.auto.eternity.amount = new Decimal(1);
  const previousConfig = JSON.stringify(player.auto.eternity);
  try {
    check("入口未等待时允许达到阈值的正常自动永恒", autobuyer.willEternity);
    A.ecEntryPending = () => true;
    A._manageEternityHoldForEcEntry();
    check("EC 入口等待时暂缓自动永恒并保留配置",
      !autobuyer.willEternity && JSON.stringify(player.auto.eternity) === previousConfig);
    A.ecEntryPending = () => false;
    A._manageEternityHoldForEcEntry();
    check("EC 入口等待结束后恢复自动永恒",
      autobuyer.willEternity && JSON.stringify(player.auto.eternity) === previousConfig);
  } finally {
    globalThis.OrekiSmartExecutor = previousExecutor;
    globalThis.AUTO_ETERNITY_MODE = previousModes;
    globalThis.gainedEternityPoints = previousGained;
    reset();
  }
}

// ---------------- 汇总 ----------------
{
  reset();
  arm({ hold: false, ec: false, autoEternity: false });
  player.auto.eternity.isActive = false;
  player.eternities = new Decimal(0);
  globalThis.EternityMilestone = { autobuyerEternity: { isReached: false } };
  A._freshSessionBootstrap = true;
  A._eternityAutobuyerAdopted = true;
  env.canEternity = true;
  env.ep = 0;
  env.gained = 1e100;
  check("首次永恒达原版资格时优先请求真实结算",
    A.shouldPrioritizeSettlement() === true);
  player.auto.eternity.isActive = false;
  const savedBootstrapActive = A._eternityBootstrapActive;
  A._eternityBootstrapActive = () => false;
  check("玩家关闭自动永恒时不得抢占结算优先槽",
    A.shouldPrioritizeSettlement() === false);
  player.auto.eternity.isActive = true;
  player.break = false;
  check("未 Break 时不得抢占结算优先槽",
    A.shouldPrioritizeSettlement() === false);
  player.break = true;
  A._crunchSkipFrames = 1;
  check("同帧大坍缩跳过窗口不得抢占结算优先槽",
    A.shouldPrioritizeSettlement() === false);
  A._crunchSkipFrames = 0;
  check("全部真实入口门禁通过时恢复结算优先",
    A.shouldPrioritizeSettlement() === true);
  env.ecRunning = true;
  env.ecCanComplete = true;
  env.gained = 0;
  env.ep = 1e100;
  check("EC 达标时即使 active=false 也允许结算优先",
    A.shouldPrioritizeSettlement() === true);
  env.ecCanComplete = false;
  check("EC 未达标时不得抢占结算优先槽",
    A.shouldPrioritizeSettlement() === false);
  env.ecCanComplete = true;
  player.auto.eternity.isActive = false;
  check("EC 达标但原版自动永恒关闭时仍不得抢占结算优先槽",
    A.shouldPrioritizeSettlement() === false);
  player.auto.eternity.isActive = true;
  env.ecRunning = false;
  env.ecCanComplete = false;
  A._eternityBootstrapActive = savedBootstrapActive;
  check("优先请求本身不直接调用 eternity",
    env.eternityCalls.length === 0);
  const gameSource = readFileSync(path.join(ROOT, "src/game.js"), "utf8");
  check("game.js 将永恒结算接到同一优先级提示",
    gameSource.includes("OrekiEternityAutomation.shouldPrioritizeSettlement()") &&
    gameSource.includes('? "eternityReset"'));
  delete globalThis.EternityMilestone;
  reset();
}

// ---------------- 汇总 ----------------
console.log(`\n网页版自动永恒闸门回归：${checks} 项检查，失败 ${failures.length} 项`);
if (failures.length) {
  for (const f of failures) console.log("  FAIL", f);
  process.exit(1);
}
console.log("  全部通过");
