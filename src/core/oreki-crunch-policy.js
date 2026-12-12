// ---------------------------------------------------------------------------
// [R96] 智能大坍缩决策（Web 侧，与 Android OrekiCrunchPolicy 语义等价）
//
// 玩家反馈：自动大坍缩在大部分时间里只是打断成长。这里把「要不要坍缩」从
// 固定节奏改成目标驱动；所有判据来自原版真实状态（挑战 / ID 解锁门槛 /
// 永恒前判据 / 已 Break），不写游戏内时间点、不以重置次数作为性能依据。
//
// 规则优先级（与 Android OrekiCrunchPolicy 逐条同序，改顺序必须双端同步）：
//   1. 挑战运行中             → 放行 challenge-running（挑战结算不能被收益策略拦截）
//   2. 尚未完成首次无限        → 放行 pre-infinity（坍缩是进入无限层的唯一入口）
//   3. 未 Break               → 放行 pre-break-ip（坍缩是攒 IP 的唯一入口）
//   4. 已进入永恒层（首次永恒后、膨胀前）→ **收益驱动 + 周期结算**：
//      a. 一次坍缩至少让 IP 涨 10 倍 → 放行 eternity-ip-jump
//      b. 自适应成长窗口到期         → 放行 eternity-cycle（保证 IP→ID 购买链不断）
//      c. 其余                       → 等待 eternity-grow（自适应窗口最多 30 分钟）
//      EC2 优先等待实际收益达到挑战目标，十分钟后只为近期仍增长的候选继续等待。
//      **刻意不用 canEternity 放行**：永恒层里 maxIP 长期 ≥ 1.797e308、canEternity
//      几乎恒真，用它放行等价于回到无条件坍缩（实测 maxIP 平台 1e593 依旧）；
//      能否结算永恒由 `OrekiEternity` 自己的收益门槛判断，与坍缩无关。
//      **为什么要周期结算**：纯等待（只剩 10 分钟上限）时 maxAM 指数只有 ~87/min
//      —— 因为坍缩产出的 IP 是「无限维度」购买链的燃料，完全按住会让 ID 等级停摆；
//      持续结算时实测 327~755/min。30 秒一次既保留「不要每帧坍缩」的初衷，又不断链。
//      **为什么不能再无条件放行**：实测（bigE=3、EP=2.16）无条件 allow ⇒ 坍缩按
//      TIME 节奏持续重置维度，高倍速下几乎每帧一次（infinities 达 1e7.85）⇒
//      第八维度的「数量」永远长不起来 ⇒ 星系/维度提升这些「按维度数量递增」的
//      门槛永远达不到 ⇒ 生产乘数停滞：maxIP 平台 1e593、maxAM 平台 1e124044、
//      星系 111 与维度提升 1253 十分钟零增长、首个永恒升级买不起。
//   5. 首次永恒前：本永恒 maxIP 已达永恒门槛（canEternity）→ 放行 eternity-ready
//   6. 一次坍缩至少让 IP 涨 10 倍 → 放行 ip-jump
//      **必须排在「等 ID 峰值」之前**：ID6→ID7 的峰值窗口实测要 1.7 小时，
//      等峰值等于放弃这期间全部 IP 增长；而 ≥10 倍收益的循环约 4~10 分钟一轮。
//   7. 下一个未解锁无限维度（tier 1..8）：
//      a. 反物质峰值已达标   → 放行 id-peak-reached（解锁不会被坍缩破坏）
//      b. IP 已够、只差峰值  → 等待 id-peak-wait（15 分钟上限，超时放行一次）
//      c. 其余               → 放行 id-ip-farm（IP 还不够，坍缩是攒 IP 的唯一入口）
//   8. 8 个维度全部解锁且收益不足 → 等待 gain-wait（3 分钟上限，超时放行一次）
//   9. 任何判据读取异常 → fail-closed 阻止（reason 以 `exception:` 开头）
//
// 「永恒层」判定与 Android 的 `OrekiStageAuto.eternitiesZero()` 同口径（见
// `isInEternityLayer()` 注释），不能用 `PlayerProgress.eternityUnlocked()`：
// 后者在现实重置后仍恒为 true，而现实会把 EP / 永恒次数 / 已购永恒升级全部清零
// —— 那时玩家实际是在重爬首次永恒，必须继续走「首次永恒前」分支。
//
// 为什么等待必须带上限：目标驱动策略在「等峰值 / 等收益」时会暂停坍缩，
// 判据一旦误判（门槛读错、阶段判断错），无限等待会把通关永久卡死
// （R96 实测 Android 端 IP 冻结 46 分钟）。上限用真实墙钟累计，不用帧数或
// 游戏内时间（帧率与倍速都会变）。ID 峰值、EC2 基础窗口及普通收益等待分别为 15 / 10 / 3 分钟。
// 仍在增长的 EC2 最多等待 15 分钟，普通永恒层由 1 至 30 分钟的自适应周期给出有界放行。
//
// 只读，不修改玩家设置、不写存档字段；节奏仍由原版自动器执行。
// ---------------------------------------------------------------------------

const TAG = "OREKI_CRUNCH_DEC";

/** ID 峰值等待上限：15 分钟（与 Android `PEAK_WAIT_LIMIT_NS` 的 900000 ms 一致）。 */
const PEAK_WAIT_LIMIT_MS = 900000;

/** 收益等待上限：3 分钟（与 Android `GAIN_WAIT_LIMIT_NS` 的 180000 ms 一致）。 */
const GAIN_WAIT_LIMIT_MS = 180000;

// EC2 禁用无限维度。十分钟后只有实际坍缩收益近期仍在增长，才有界延长。
const EC2_BASE_WAIT_MS = 600_000;
const EC11_GROW_WAIT_MS = 240_000;
const EC2_MAX_WAIT_MS = 900_000;
const EC2_RECENT_GROWTH_MS = 60_000;
let ec2Growth = null;
let ec11Growth = null;

/**
 * [R99] 永恒层「成长窗口」自适应起点（毫秒），与 Android
 * `OrekiCrunchPolicy.ETERNITY_GROW_START_SECONDS` 的 60000 ms 一致。
 *
 * 实测缺陷（R99 接手存档 bigE=1 / EP=6 / IP≈6.5e157）：固定 30 秒窗口下
 * `thisInfinity.maxAM` 只能长到 e24321 就被清空，单次坍缩收益恒定
 * ⇒ `thisEternity.maxIP` 永久停在 6.4e157，而第 2 次永恒要求 1.797e308。
 * 窗口必须随「没长起来」而扩张：60→120→240→480→960→1800 秒，
 * 某次结算让 IP 翻倍以上就回落到起点。
 */
const ETERNITY_GROW_START_MS = 60000;

/** 成长窗口上限（毫秒）：30 分钟，与 Android `ETERNITY_GROW_MAX_SECONDS=1800` 一致。 */
const ETERNITY_GROW_MAX_MS = 1800000;

/** IP 翻倍判据（log10(2)）。 */
const IP_DOUBLE_LOG10 = 0.3010299956639812;

/** 当前成长窗口（毫秒）；跨帧保留，成功跃升后回落起点。 */
let eternityGrowMs = ETERNITY_GROW_START_MS;

/** 上一次窗口结算时的 IP log10；用于判断这一窗口是否值得。 */
let lastCycleIpLog10 = null;

/** [R99] 当前永恒层成长窗口（毫秒），供托管间隔写入方使用。 */
export function eternityWaitMs() {
  synchronizeSave();
  return eternityGrowMs;
}

/** 上一次打印的决策（只用于节流日志：状态翻转才打印）。 */
let lastKey = null;

/** 当前连续等待的开始时刻（单调时钟毫秒）；null 表示没有在等待。 */
let waitStartedAt = null;

/** 永恒层上一次「周期结算」的时刻（单调时钟毫秒）；null 表示本周期尚未起算。 */
let lastEternityCycleAt = null;

/**
 * [PR #57 review] 同一帧决策缓存。
 *
 * 原生 BigCrunchAutobuyerState.willInfinity() 与 game.js 托管层都会在同一帧调用
 * decide()；若第二次调用重新 evaluate()，一次性 eternity-cycle 的 allow 会被
 * 第二次 deny 覆盖，导致原生自动器不坍缩。beginFrame() 在每帧 gameLoop 开头清空，
 * 同一帧内所有调用返回同一份决策。50ms TTL 仅用于 gameLoop 之外的探针调用兜底。
 */
let frameDecision = null;
let frameDecisionAt = 0;
/** 缓存决策对应的 Infinity run 标记；同帧内微步坍缩重置后必须失效。 */
let frameDecisionMarker = null;
const FRAME_CACHE_TTL_MS = 50;

/**
 * [PR #57 review] 一次性 release 保留：
 * eternity-cycle / stall-* 的 allow 只出现一次；缓存只在同帧有效，下一帧仍可能
 * 回到 deny。保留一个短窗口，让原生自动器在 interval 被接管后真正结算。
 */
let pendingRelease = null;
const RELEASE_HOLD_MS = 15000;

/**
 * [R104 P1] 「EP 高位但无法永恒」时强制压住坍缩的窗口状态。
 *
 * 真实事故（pass8，72 分钟真实新档）：第一次现实后 EP 指数已 3682.7（realities=5），
 * 但 Player.canEternity=false（gEP≈1e4.38 远小于 EP），坍缩策略在
 * eternity-ip-jump（allow）与 eternity-grow（deny）之间**每帧 1:1 交替**
 * （console 实测 23844 : 23844 次）⇒ 托管间隔每帧被恢复成短间隔 ⇒ 反物质峰值
 * 恒等 1e25.699、maxIP 只在 1e84~278 抖动 ⇒ gEP 永远抬不动 ⇒
 * isRealityAvailable（maxEP.exponent ≥ 4000）永不可达。
 *
 * 修法：EP 指数已很高（≥3000）且当前不能永恒时，暂停坍缩，让反物质峰值连续长
 * 10 个数量级（或 120 s 上限）再恢复既有判据；一次高收益坍缩把 maxIP 拉上去后
 * gEP 才能重新超过 EP，永恒→EP 增长→现实门槛才可能推进。
 */
let epHighGrowStartedAt = null;
let epHighGrowBaseMaxAMLog10 = null;
let policyPlayer = null;
let policySaveId = null;

/** 进入「EP 高位压坍缩」窗口的最低 EP 指数（e3000）。 */
const EP_HIGH_GROW_MIN_EXPONENT = 3000;

/** 压坍缩窗口的硬上限（毫秒）：到点必须放行一次，避免判据误判把循环永久按住。 */
const EP_HIGH_GROW_MAX_MS = 120000;

/** 反物质峰值至少需要新长出的数量级。 */
const EP_HIGH_GROW_MIN_ORDERS = 10;

/** 读「本次无限运行」的标记：真实大坍缩会把 realTime/time/maxAM 归零。 */
function readCrunchMarker() {
  try {
    const records = player && player.records && player.records.thisInfinity;
    if (!records) return null;
    const realTime = Number(records.realTime);
    let maxAMLog = null;
    let maxAMIsZero = false;
    try {
      if (records.maxAM) {
        if (typeof records.maxAM.eq === "function" && records.maxAM.eq(0) === true) {
          maxAMIsZero = true;
        }
        if (typeof records.maxAM.log10 === "function") {
          const log = records.maxAM.log10();
          // maxAM 归零时 log10 = -Infinity；既不能按 finite 过滤，也要显式标记零。
          if (log === -Infinity) maxAMIsZero = true;
          else if (typeof log === "number" && !Number.isNaN(log)) maxAMLog = log;
        }
      }
    } catch (e) { /* ignore */ }
    return {
      realTime: Number.isFinite(realTime) ? realTime : null,
      maxAMLog,
      maxAMIsZero,
    };
  } catch (e) {
    return null;
  }
}

/** 存档身份：用于让 pendingRelease / 同帧缓存不跨存档泄漏。 */
function readSaveId() {
  try {
    const value = player && player.records && player.records.gameCreatedTime;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch (e) {
    return null;
  }
}

function clearPolicyState() {
  OrekiCrunchPolicy.beginFrame();
  pendingRelease = null;
  lastKey = null;
  waitStartedAt = null;
  lastEternityCycleAt = null;
  eternityGrowMs = ETERNITY_GROW_START_MS;
  lastCycleIpLog10 = null;
  epHighGrowStartedAt = null;
  epHighGrowBaseMaxAMLog10 = null;
  ec2Growth = null;
  ec11Growth = null;
}

function synchronizeSave() {
  const currentPlayer = typeof player === "undefined" ? null : player;
  const currentSaveId = readSaveId();
  // 导入或复制的两个档可以拥有相同创建时间，载入后仍需各自重新判定。
  if (currentPlayer === policyPlayer && currentSaveId === policySaveId) return;
  policyPlayer = currentPlayer;
  policySaveId = currentSaveId;
  clearPolicyState();
}

/** 标记是否显示「上一无限运行已被重置」= 发生真实大坍缩/永恒。 */
function crunchConsumedSince(start, now) {
  if (!start || !now) return false;
  if (start.realTime !== null && now.realTime !== null && now.realTime < start.realTime - 1e-9) {
    return true;
  }
  if (now.maxAMIsZero === true && start.maxAMIsZero !== true) return true;
  if (start.maxAMLog !== null && now.maxAMLog !== null && now.maxAMLog < start.maxAMLog - 1e-9) {
    return true;
  }
  return false;
}

/** 标记是否可读（realTime 是主判据；读档瞬间可能缺失）。 */
function markerReadable(marker) {
  return Boolean(marker && marker.realTime !== null);
}

function isOneShotReason(reason) {
  return reason === "eternity-cycle" || reason.startsWith("stall-");
}

function throttleLog(decision) {
  const key = `${decision.allow}:${decision.reason}`;
  if (key === lastKey) return;
  lastKey = key;
  console.info(`[${TAG}] allow=${decision.allow} reason=${decision.reason}`);
}

/**
 * 单调时钟毫秒：优先 `performance.now()`（不受系统时间跳变影响），
 * 没有 performance 时退化到 `Date.now()`（Node 测试环境同样可用）。
 */
function monotonicNowMs() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export class OrekiCrunchPolicy {
  /** 每帧 gameLoop 开头调用一次：清空同帧决策缓存（不触碰 pending release）。 */
  static beginFrame() {
    frameDecision = null;
    frameDecisionAt = 0;
    frameDecisionMarker = null;
  }

  static decide() {
    synchronizeSave();
    const now = monotonicNowMs();
    const currentMarker = readCrunchMarker();

    // 同帧缓存：原生自动器先调用，game.js 托管层后调用，必须看到同一份决策。
    // 同帧内 Autobuyers.tick() 可能跑多个微步；若其中一次微步已真实坍缩，
    // thisInfinity 标记被重置，本帧后续微步不得继续复用坍缩前的 allow。
    // 标记不可读时无法证明“未坍缩”，fail-safe 失效缓存，避免复用坍缩前 allow。
    if (frameDecision && (!markerReadable(currentMarker) || !markerReadable(frameDecisionMarker))) {
      frameDecision = null;
      frameDecisionAt = 0;
      frameDecisionMarker = null;
    } else if (frameDecision && crunchConsumedSince(frameDecisionMarker, currentMarker)) {
      frameDecision = null;
      frameDecisionAt = 0;
      frameDecisionMarker = null;
    }
    if (frameDecision && now - frameDecisionAt <= FRAME_CACHE_TTL_MS) {
      return frameDecision;
    }

    // pending release：一次性 allow 的保留窗口。只有「上一无限运行被重置」
    // （真实大坍缩/永恒）才视为已消费；Currency.infinities 的被动增长不算。
    if (pendingRelease) {
      if (now >= pendingRelease.until) {
        pendingRelease = null;
      } else {
        const marker = readCrunchMarker();
        if (!markerReadable(marker)) {
          // 标记不可读时无法验证是否已消费；停止强制 allow，交回策略重新判断。
          pendingRelease = null;
        } else if (crunchConsumedSince(pendingRelease.marker, marker)) {
          pendingRelease = null;
        } else {
          const decision = {
            allow: true,
            reason: `release-pending:${pendingRelease.reason}`,
          };
          frameDecision = decision;
          frameDecisionAt = now;
          frameDecisionMarker = currentMarker;
          throttleLog(decision);
          return decision;
        }
      }
    }

    let decision;
    try {
      decision = this.evaluate();
    } catch (e) {
      decision = { allow: false, reason: `exception:${e && e.name ? e.name : "unknown"}` };
    }
    // 只要放行，就结束本轮连续等待（与 Android 各放行分支的 waitStartedAt = 0 同义）。
    if (decision.allow) waitStartedAt = null;

    // 一次性 allow（周期结算/等待上限）保留到原生自动器能消费为止。缓存只覆盖同帧，
    // 若下一帧已回到 deny，没有这个窗口就会错过唯一结算机会。
    if (decision.allow && isOneShotReason(decision.reason)) {
      const marker = readCrunchMarker();
      if (markerReadable(marker)) {
        pendingRelease = {
          until: now + RELEASE_HOLD_MS,
          marker,
          reason: decision.reason,
        };
      }
    }

    frameDecision = decision;
    frameDecisionAt = now;
    frameDecisionMarker = currentMarker;
    throttleLog(decision);
    return decision;
  }

  /** 仅供自检/测试复位（不改游戏状态）。 */
  static resetForTest() {
    policyPlayer = null;
    policySaveId = null;
    clearPolicyState();
  }

  static evaluate() {
    // 1) 挑战结算优先：挑战里坍缩是完成的唯一手段。
    if (NormalChallenge.isRunning || InfinityChallenge.isRunning) {
      return { allow: true, reason: "challenge-running" };
    }
    // 2) 尚未完成首次无限（原版 hasInfinity 口径）：坍缩是进入无限层的唯一入口。
    if (!PlayerProgress.infinityUnlocked()) return { allow: true, reason: "pre-infinity" };
    // 3) 首次 Break 之前：坍缩是攒 IP 的唯一入口。
    if (!player.break) return { allow: true, reason: "pre-break-ip" };
    // 4) [R96 第四轮] 永恒层（首次永恒后、膨胀前）**不再无条件放行**：
    //    只按「这一次坍缩值不值得」判断：收益 ≥ 10× 当前 IP 才结算，否则按住让
    //    维度 / 星系长起来。
    //
    //    **刻意不在这里用 canEternity 放行**（Android 实机 A/B 教训）：永恒层里
    //    maxIP 早已 ≥ 1.797e308，canEternity 长期为真，用它放行等于又回到无条件
    //    坍缩（实测日志第一帧就是 `allow=true reason=eternity-ready`，maxIP 平台
    //    1e593 依旧、galaxies/dimensionBoosts 依旧不涨）。真正决定能否结算永恒的是
    //    `OrekiEternity` 的「gainedEP ≥ 10×EP」门槛，与坍缩无关，交给它自己判断。
    if (this.isInEternityLayer()) {
      const challenge = globalThis.EternityChallenge?.current;
      const eligibleChallenge = challenge && challenge.config.restriction === undefined &&
        !challenge.isFullyCompleted && !challenge.isGoalReached;
      if (!eligibleChallenge || challenge.id !== 2) ec2Growth = null;
      if (!eligibleChallenge || challenge.id !== 11) ec11Growth = null;
      // 有次数或限时约束的挑战保留既有判据。其他挑战先比较原版实际结算收益。
      const challengeGain = eligibleChallenge && Player.canCrunch ? gainedInfinityPoints() : null;
      if (challengeGain && Currency.infinityPoints.value.plus(challengeGain).gte(challenge.currentGoal)) {
        epHighGrowStartedAt = null;
        epHighGrowBaseMaxAMLog10 = null;
        return { allow: true, reason: "eternity-challenge-goal" };
      }
      // EC2 禁用无限维度。过早坍缩会重置反物质维度，打断最主要的增长来源。
      // 等真实收益将 IP 推到挑战目标。区分有增长的窗口与停滞，保留原版结算入口。
      if (eligibleChallenge && challenge.id === 2) {
        return this.waitForEc2Growth(challenge.completions, challengeGain);
      }
      // EC11 的反物质产量需要时间爬升，低收益坍缩会反复清空增长。
      if (eligibleChallenge && challenge.id === 11) {
        return this.waitForEc11Growth(challenge.completions);
      }
      // [R104 P1] EP 高位 + 无法永恒：先压住坍缩让反物质峰值长大（见文件模块状态注释）。
      const epLog10 = Currency.eternityPoints.value.log10();
      if (!Player.canEternity && epLog10 >= EP_HIGH_GROW_MIN_EXPONENT) {
        const nowHigh = monotonicNowMs();
        const maxAMLog10 = player.records.thisEternity.maxAM.log10();
        if (epHighGrowStartedAt === null) {
          epHighGrowStartedAt = nowHigh;
          epHighGrowBaseMaxAMLog10 = maxAMLog10;
        }
        const grew = maxAMLog10 - epHighGrowBaseMaxAMLog10 >= EP_HIGH_GROW_MIN_ORDERS;
        if (!grew && nowHigh - epHighGrowStartedAt < EP_HIGH_GROW_MAX_MS) {
          return this.waitWithin("ep-high-grow", EP_HIGH_GROW_MAX_MS);
        }
        epHighGrowStartedAt = null;
        epHighGrowBaseMaxAMLog10 = null;
      } else {
        epHighGrowStartedAt = null;
        epHighGrowBaseMaxAMLog10 = null;
      }
      const leapEternity = this.gainVersusIp();
      if (leapEternity !== null && leapEternity >= 1) {
        // 收益够一个数量级：立刻结算，并把周期计时重新起算（与 Android 同序）。
        lastEternityCycleAt = monotonicNowMs();
        // [R99] 真正的大跃升：窗口回落到起点，重新按需扩张。
        if (eternityGrowMs > ETERNITY_GROW_START_MS) eternityGrowMs = ETERNITY_GROW_START_MS;
        return { allow: true, reason: "eternity-ip-jump" };
      }
      // [R99] 自适应成长窗口（替代固定 30 秒周期）：固定窗口会让反物质每次都在
      // 同一量级被清空 ⇒ 单次坍缩收益恒定 ⇒ maxIP 永远到不了 1.797e308。
      const now = monotonicNowMs();
      if (lastEternityCycleAt === null) lastEternityCycleAt = now;
      if (now - lastEternityCycleAt >= eternityGrowMs) {
        const ipNow = Player.infinityPoints;
        const ipLog = (ipNow === undefined || ipNow === null) ? null : ipNow.log10();
        const previous = lastCycleIpLog10;
        lastCycleIpLog10 = ipLog;
        lastEternityCycleAt = now;
        const doubled = previous !== null && ipLog !== null && (ipLog - previous) >= IP_DOUBLE_LOG10;
        if (doubled) {
          if (eternityGrowMs > ETERNITY_GROW_START_MS) eternityGrowMs = ETERNITY_GROW_START_MS;
        } else if (eternityGrowMs < ETERNITY_GROW_MAX_MS) {
          eternityGrowMs = Math.min(eternityGrowMs * 2, ETERNITY_GROW_MAX_MS);
        }
        console.info(`[${TAG}] eternity window settle ipLog=${ipLog} prev=${previous} doubled=${doubled} next=${eternityGrowMs}ms`);
        return { allow: true, reason: "eternity-cycle" };
      }
      // 自适应周期本身有上限，等待使用同一个截止时间。
      return { allow: false, reason: "eternity-grow" };
    }

    ec2Growth = null;

    // 5) 首次永恒前：本永恒 maxIP 已达到 `Player.eternityGoal`（= Player.canEternity）
    //    → 立刻放行，让原版 canEternity + 自动永恒结算接手。
    if (Player.canEternity) return { allow: true, reason: "eternity-ready" };

    // 6) 一次坍缩至少让 IP 涨一个数量级 → 立刻结算，保持 IP 增长循环。
    //    **必须排在「等 ID 峰值」之前**（与 Android 同序）：ID6→ID7 的反物质峰值窗口
    //    实测要 1.7 小时（AM 增长约 1.3 指数/秒），等峰值会把 IP 增长掐死在窗口里；
    //    而「收益 ≥ 10 倍 IP」循环约 4~10 分钟就能让 IP 涨一个量级。
    const leap = this.gainVersusIp();
    if (leap !== null && leap >= 1) return { allow: true, reason: "ip-jump" };

    // 7) 下一个未解锁的无限维度：按「峰值 → IP → 生长」排序。
    const pending = this.nextLockedDimension();
    if (pending !== null) {
      const maxAM = player.records.thisEternity.maxAM;
      // a. 峰值达标：解锁不会被坍缩破坏，随时可以坍缩。
      if (maxAM.gte(pending.peakRequirement)) {
        return { allow: true, reason: "id-peak-reached" };
      }
      // b. IP 已够、只差反物质峰值：此刻坍缩会重置反物质、推迟解锁窗口（带上限）。
      if (Currency.infinityPoints.value.gte(pending.ipRequirement)) {
        return this.waitWithin("id-peak-wait", PEAK_WAIT_LIMIT_MS);
      }
      // c. IP 还不够：坍缩是攒 IP 的唯一入口。
      return { allow: true, reason: "id-ip-farm" };
    }

    // 8) 8 个维度全部解锁、收益还不够：让反物质继续成长（带上限）。
    return this.waitWithin("gain-wait", GAIN_WAIT_LIMIT_MS);
  }

  /**
   * 是否已进入永恒层（= Android `OrekiStageAuto.eternitiesZero()` 取反同口径）。
   *
   * Android 的 `eternitiesZero()`（R94 起）判的是「永恒点数 == 0 且已购永恒升级 == 0
   * 且大永恒 == 0」，三项全零才算「还在首次永恒前」。这里逐项同口径：
   *   · `player.eternities`      —— 大永恒次数（现实重置会清零）
   *   · `player.eternityPoints`  —— 当前 EP（现实重置会清零）
   *   · `player.eternityUpgrades` —— 已购永恒升级（现实重置会 clear）
   *
   * 不能用 `PlayerProgress.eternityUnlocked()`：它把 `realities > 0` 也算「已解锁」，
   * 现实重置后恒为 true，会让玩家在重爬首次永恒时错误进入永恒层分支（Android 不会）。
   * 任一项读取异常按 fail-closed 交给 decide() 的异常分支处理。
   */
  static isInEternityLayer() {
    if (player.eternities.gt(0)) return true;
    if (player.eternityPoints.gt(0)) return true;
    return player.eternityUpgrades.size > 0;
  }

  /**
   * 仅保留当前无限运行的估值。超过基础窗口后，用最近一分钟内的实际收益增长
   * 区分还有希望的爬升与停滞，绝不跨过最大窗口，或直接写入挑战结果。
   */
  static waitForEc2Growth(completions, gain) {
    const now = monotonicNowMs();
    const marker = readCrunchMarker();
    const gainExponent = gain?.log10();
    if (!ec2Growth || ec2Growth.completions !== completions || crunchConsumedSince(ec2Growth.marker, marker)) {
      ec2Growth = { completions, startedAt: now, improvedAt: null, gainExponent, marker };
    } else {
      ec2Growth.marker = marker;
      if (Number.isFinite(gainExponent) &&
        (!Number.isFinite(ec2Growth.gainExponent) || gainExponent >= ec2Growth.gainExponent + 1)) {
        ec2Growth.gainExponent = gainExponent;
        ec2Growth.improvedAt = now;
      }
    }

    const elapsed = now - ec2Growth.startedAt;
    const growing = Number.isFinite(gainExponent) && ec2Growth.improvedAt !== null &&
      now - ec2Growth.improvedAt < EC2_RECENT_GROWTH_MS;
    if (elapsed >= EC2_MAX_WAIT_MS || (elapsed >= EC2_BASE_WAIT_MS && !growing)) {
      ec2Growth = null;
      return { allow: true, reason: "stall-eternity-grow" };
    }
    return { allow: false, reason: "eternity-grow" };
  }

  static waitForEc11Growth(completions) {
    const now = monotonicNowMs();
    const marker = readCrunchMarker();
    if (!ec11Growth || ec11Growth.completions !== completions || crunchConsumedSince(ec11Growth.marker, marker)) {
      ec11Growth = { completions, startedAt: now, marker };
    }
    ec11Growth.marker = marker;
    if (now - ec11Growth.startedAt >= EC11_GROW_WAIT_MS) {
      ec11Growth = null;
      return { allow: true, reason: "stall-ec11-grow" };
    }
    return { allow: false, reason: "ec11-grow" };
  }

  /**
   * 连续等待 + 上限：等待超过 `limitMs` 后放行一次（`stall-<reason>`），
   * 避免判据误判导致永久停摆。与 Android `waitWithin` 同语义；计时用单调时钟。
   */
  static waitWithin(reason, limitMs) {
    const now = monotonicNowMs();
    if (waitStartedAt === null) {
      waitStartedAt = now;
    } else if (now - waitStartedAt >= limitMs) {
      waitStartedAt = null;
      return { allow: true, reason: `stall-${reason}` };
    }
    return { allow: false, reason };
  }

  /**
   * `log10(gainedInfinityPoints) - log10(当前 IP)`：本次坍缩相对现有余额的数量级差。
   * 读不到返回 null（调用方按「收益不够」处理，等上限兜底）。
   *
   * 数值口径与 Android `gainVersusIp` 一致（原版 `BigDouble.log10()`）。
   *
   * 取值路径：`gainedInfinityPoints` 是 `game.js` 的导出，由 `merge-globals.js`
   * 挂到全局（与本文件其它原版全局同一条路；`big-crunch-autobuyer.js` 原版代码本来
   * 就是这样直接调用它的），所以这里直接调用全局函数、不 `import` game.js —— 避免
   * `game.js → autobuyers → big-crunch-autobuyer → 本模块 → game.js` 的 ESM 循环依赖。
   * 同一函数对象、同一公式，不另写一份换算。
   */
  static gainVersusIp() {
    if (typeof gainedInfinityPoints !== "function") return null;
    const gained = gainedInfinityPoints();
    const ip = Currency.infinityPoints.value;
    if (gained === null || gained === undefined || ip === null || ip === undefined) return null;
    return gained.log10() - ip.log10();
  }

  /**
   * 找出「下一个未解锁的无限维度」及其门槛。
   * 峰值门槛取原版 `amRequirement`（原版 `canUnlock` / `antimatterRequirementReached` 判的就是它，
   * Android 侧对应 `ID.k()`），IP 门槛取原版 `ipRequirement`。
   */
  static nextLockedDimension() {
    for (let tier = 1; tier <= 8; tier++) {
      const id = InfinityDimension(tier);
      if (id.isUnlocked) continue;
      return { tier, peakRequirement: id.amRequirement, ipRequirement: id.ipRequirement };
    }
    return null;
  }
}
