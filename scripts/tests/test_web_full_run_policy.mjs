import assert from "node:assert/strict";
import test from "node:test";
import { GameSaveSerializer } from "../../src/core/storage/serializer.js";
import { observedOutcome } from "../web-long-run-observer.mjs";
import {
  buildGateSummary,
  confirmationElapsedSeconds,
  checkpointExportError,
  classifyFirstReality,
  measureContinuity,
  nextCheckpointSlot,
  overallResult,
  quarantineRuntimeGates,
  recordCheckpointExport,
  recordContinuityCheck,
  recordOfflineProgress,
  recordPageContinuity,
  validateRunnerOptions,
} from "../web-full-run-policy.mjs";

test("运行器超时、中断或异常时不会发布终局通过", () => {
  const summary = { result: "GAMEEND-PASS", resultReason: "已观察到终局" };
  assert.equal(observedOutcome(summary, null).status, "RUNNING");
  assert.equal(observedOutcome(summary, { code: 0 }).status, "GAMEEND-PASS");
  for (const [exit, expected] of [
    [{ code: 124 }, "RUNNER-TIMEOUT"],
    [{ code: 137 }, "RUNNER-INTERRUPTED"],
    [{ signal: "SIGTERM" }, "RUNNER-INTERRUPTED"],
    [{ code: 2 }, "RUNNER-ERROR"],
  ]) {
    const outcome = observedOutcome(summary, exit);
    assert.equal(outcome.status, expected);
    assert.notEqual(outcome.reason, summary.resultReason);
  }
  assert.equal(observedOutcome({ result: "PACING-FAIL" }, { code: 2 }).status, "PACING-FAIL");
});

test("宿主暂停导致的墙钟与单调时钟分离必须阻断", () => {
  assert.deepEqual(
    measureContinuity(
      { wallMs: 1000, monotonicMs: 1000 },
      { wallMs: 306000, monotonicMs: 6000 },
    ),
    {
      wallGapSeconds: 305,
      monotonicGapSeconds: 5,
      divergenceSeconds: 300,
    },
  );
  const continuity = {
    maxObservedDivergenceSeconds: 0,
    breaks: [],
  };
  assert.equal(recordContinuityCheck(
    continuity,
    { wallMs: 1000, monotonicMs: 1000 },
    { wallMs: 62000, monotonicMs: 61000 },
  ), null);
  const detected = recordContinuityCheck(
    continuity,
    { wallMs: 1000, monotonicMs: 1000 },
    { wallMs: 306000, monotonicMs: 6000 },
  );
  assert.equal(detected.divergenceSeconds, 300);
  assert.equal(continuity.maxObservedDivergenceSeconds, 300);
  assert.equal(continuity.breaks.length, 1);
});

test("原版离线补算必须写入 runtimeErrors 并阻断总体 PASS", () => {
  const summary = {
    runtimeErrors: [],
    continuity: {
      offlineTimeUsedMs: null,
      offlineTimeUsedSeconds: null,
    },
  };
  assert.equal(recordOfflineProgress(summary, { offlineTimeUsed: 0 }), null);
  assert.equal(recordOfflineProgress(summary, { offlineTimeUsed: 8500 }), null);
  assert.match(
    recordOfflineProgress(summary, { offlineTimeUsed: 271000 }),
    /离线进度/,
  );
  assert.deepEqual(summary.runtimeErrors, [
    "offline-progress: 原版已模拟 271 秒离线进度",
  ]);
  recordOfflineProgress(summary, { offlineTimeUsed: 271000 });
  assert.equal(summary.runtimeErrors.length, 1);
});

test("offlineTimeUsed 探针缺失时必须失败关闭，不能伪装为 0ms", () => {
  const summary = {
    runtimeErrors: [],
    continuity: { offlineTimeUsedMs: null, offlineTimeUsedSeconds: null },
  };
  assert.match(recordOfflineProgress(summary, { offlineTimeUsed: null }), /无法读取/);
  assert.equal(summary.continuity.offlineTimeUsedMs, null);
  assert.equal(summary.runtimeErrors.length, 1);
});

test("运行期离线补算可由页面心跳、双时钟偏差与离线弹窗捕获", () => {
  const summary = { runtimeErrors: [] };
  recordPageContinuity(summary, {
    maxHeartbeatGapMs: 245_000,
    pageWallSeconds: 780,
    offlineCatchupSeen: {
      catchupSeconds: 231,
      text: "在你离开的 3 分 51 秒里",
    },
  }, 549);
  assert.deepEqual(summary.runtimeErrors, [
    "page-heartbeat: 页面心跳中断 245 秒",
    "page-clock: 页面墙钟比 Node 连续时钟多 231 秒",
    "offline-catchup-seen: 检测到原版离线补算弹窗，约 231 秒",
  ]);
  recordPageContinuity(summary, {
    maxHeartbeatGapMs: 245_000,
    pageWallSeconds: 780,
    offlineCatchupSeen: { catchupSeconds: 231 },
  }, 549);
  assert.equal(summary.runtimeErrors.length, 3);
});

test("连续正常页面不会被页面心跳门禁误报", () => {
  const summary = { runtimeErrors: [] };
  recordPageContinuity(summary, {
    maxHeartbeatGapMs: 51,
    pageWallSeconds: 10.1,
    offlineCatchupSeen: null,
  }, 10);
  assert.deepEqual(summary.runtimeErrors, []);
});

test("页面心跳或双时钟读数缺失、非数值或为负时使长跑证据失效", () => {
  for (const invalid of [undefined, null, "", "0", Number.NaN, Infinity, -1]) {
    const cases = [
      { snapshot: { maxHeartbeatGapMs: invalid, pageWallSeconds: 0 }, nodeWall: 0, prefix: /^page-heartbeat:/ },
      { snapshot: { maxHeartbeatGapMs: 0, pageWallSeconds: invalid }, nodeWall: 0, prefix: /^page-clock:/ },
      { snapshot: { maxHeartbeatGapMs: 0, pageWallSeconds: 0 }, nodeWall: invalid, prefix: /^page-clock:/ },
    ];
    for (const { snapshot, nodeWall, prefix } of cases) {
      const summary = { runtimeErrors: [] };
      recordPageContinuity(summary, snapshot, nodeWall);
      assert.equal(summary.runtimeErrors.length, 1);
      assert.match(summary.runtimeErrors[0], prefix);
      const gates = quarantineRuntimeGates({ pacing: "PASS", endgame: "PASS" }, summary.runtimeErrors.length);
      assert.equal(gates.pacing, "NOT RUN");
      assert.equal(gates.endgame, "NOT RUN");
    }
  }
});

test("连续性失效后五项独立门禁全部作废", () => {
  const gates = buildGateSummary({
    gameEnd: true,
    gameEndWallSeconds: 9000,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    confirmSeconds: 120,
    confirmRegressions: 0,
    firstRealityWallSeconds: 4300,
  });
  const quarantined = quarantineRuntimeGates(gates, 1);
  for (const name of [
    "gameplayLegality",
    "pacing",
    "endgame",
    "postEndgame",
    "saveCompatibility",
  ]) {
    assert.equal(quarantined[name], "NOT RUN");
  }
  assert.equal(quarantined.invalidatedByRuntimeErrors, 1);
  assert.equal(overallResult(quarantined, {
    gameEnd: true,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    errorCount: 1,
  }), "RUNTIME-ERROR");
});

test("存档导出 API 缺失、抛错或空文本必须成为运行错误", () => {
  assert.match(
    checkpointExportError({ save: null }),
    /GameSaveSerializer\.serialize 不可用/,
  );
  assert.equal(
    checkpointExportError({ save: "ERROR: export failed" }),
    "ERROR: export failed",
  );
  assert.match(
    checkpointExportError({ save: "" }),
    /返回空文本/,
  );
  assert.match(checkpointExportError({ save: "{}" }), /不是统一游戏存档/);
  assert.equal(checkpointExportError({ save: GameSaveSerializer.serialize({ antimatter: "10" }) }), null);
});

test("检查点按五分钟墙钟窗口编号，不重放或重复同一窗口", () => {
  assert.equal(nextCheckpointSlot(299.999, 0), null);
  assert.equal(nextCheckpointSlot(300, 0), 1);
  assert.equal(nextCheckpointSlot(301, 1), null);
  assert.equal(nextCheckpointSlot(920, 1), 3);
  assert.equal(nextCheckpointSlot(1000, 3), null);
  assert.equal(nextCheckpointSlot(Number.POSITIVE_INFINITY, 3), null);
});

test("存档导出失败必须写入 runtimeErrors 并阻断总体 PASS", () => {
  const summary = { runtimeErrors: [] };
  const exportError = recordCheckpointExport(summary, "运行结束", { save: null });
  assert.match(exportError, /GameSaveSerializer\.serialize 不可用/);
  assert.deepEqual(summary.runtimeErrors, [
    "checkpoint 运行结束: GameSaveSerializer.serialize 不可用或未返回文本",
  ]);
  const gates = buildGateSummary({
    gameEnd: true,
    gameEndWallSeconds: 9000,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    confirmSeconds: 120,
    confirmRegressions: 0,
    firstRealityWallSeconds: 4300,
  });
  assert.equal(overallResult(gates, {
    gameEnd: true,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    errorCount: summary.runtimeErrors.length,
  }), "RUNTIME-ERROR");
});

test("Reality 早于 70 分钟必须 FAIL", () => {
  assert.equal(classifyFirstReality(4199).status, "FAIL");
});

test("Reality 在 70–75 分钟仅记首现实时间带 PASS-BAND", () => {
  assert.equal(classifyFirstReality(4200).status, "PASS-BAND");
  assert.equal(classifyFirstReality(4500).status, "PASS-BAND");
});

test("Reality 晚于 75 分钟不能自动冒充整套 PACING PASS", () => {
  assert.equal(classifyFirstReality(4501).status, "NOT RUN");
});

test("超过第三阶段容差且真实观测到零次 Reality 时才判节奏失败", () => {
  assert.equal(classifyFirstReality(null).status, "NOT RUN");
  assert.equal(classifyFirstReality(null, { realities: 0, wallSeconds: 8100 }).status, "NOT RUN");
  assert.equal(classifyFirstReality(null, { realities: 1, wallSeconds: 8101 }).status, "NOT RUN");
  assert.equal(classifyFirstReality(null, { realities: null, wallSeconds: 8101 }).status, "NOT RUN");
  assert.equal(classifyFirstReality(8100).status, "NOT RUN");
  assert.equal(classifyFirstReality(8100.1).status, "NOT RUN");

  const evidence = {
    gameEnd: false, gameEndWallSeconds: null, totalWallSeconds: 8102.1, maxWallSeconds: 10800,
    confirmSeconds: 0, confirmRegressions: 0, firstRealityWallSeconds: null,
    realityObservation: { realities: 0, wallSeconds: 8102.1 },
  };
  const gates = buildGateSummary(evidence);
  assert.equal(gates.pacing, "FAIL");
  assert.equal(gates.endgame, "NOT RUN");
  assert.deepEqual(gates.firstReality, {
    status: "FAIL", reason: "reality-stage-deadline-missed", observedWallSeconds: 8102.1, realities: 0,
  });
  const outcome = overallResult(gates, evidence);
  assert.equal(outcome, "PACING-FAIL");
  assert.equal(observedOutcome({ result: outcome }, { code: 2 }).status, "PACING-FAIL");
  assert.equal(classifyFirstReality(8104, evidence.realityObservation).status, "FAIL");
});

test("180 分钟未通关为 ENDGAME FAIL，提前停止为 NOT RUN", () => {
  const timeout = buildGateSummary({
    gameEnd: false,
    gameEndWallSeconds: null,
    totalWallSeconds: 10800,
    maxWallSeconds: 10800,
    confirmSeconds: 0,
    confirmRegressions: 0,
    firstRealityWallSeconds: 5000,
  });
  assert.equal(timeout.endgame, "FAIL");
  const short = buildGateSummary({
    gameEnd: false,
    gameEndWallSeconds: null,
    totalWallSeconds: 600,
    maxWallSeconds: 600,
    confirmSeconds: 0,
    confirmRegressions: 0,
    firstRealityWallSeconds: null,
  });
  assert.equal(short.endgame, "NOT RUN");
});

test("终局后稳定性与总体结果分离", () => {
  const gates = buildGateSummary({
    gameEnd: true,
    gameEndWallSeconds: 9000,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    confirmSeconds: 120,
    confirmRegressions: 0,
    firstRealityWallSeconds: 4300,
  });
  assert.equal(gates.endgame, "PASS");
  assert.equal(gates.postEndgame, "NOT RUN");
  assert.equal(gates.pacing, "NOT RUN");
  assert.equal(overallResult(gates, {
    gameEnd: true,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    confirmSeconds: 120,
    requiredConfirmSeconds: 120,
  }), "GAMEEND-PASS");
});

test("终局确认不因秒数四舍五入提前通过", () => {
  const start = 1000;
  const gates = buildGateSummary({
    gameEnd: true, gameEndWallSeconds: 9000, totalWallSeconds: 9120,
    maxWallSeconds: 10800, confirmSeconds: 120, requiredConfirmSeconds: 120,
    confirmRegressions: 0, firstRealityWallSeconds: 4300,
  });
  const resultAt = now => overallResult(gates, {
    gameEnd: true, totalWallSeconds: 9120, maxWallSeconds: 10800,
    confirmSeconds: confirmationElapsedSeconds(start, now), requiredConfirmSeconds: 120,
  });
  assert.equal(confirmationElapsedSeconds(start, 120600), 119.6);
  assert.equal(resultAt(120600), "GAMEEND-CONFIRMATION-INCOMPLETE");
  assert.equal(confirmationElapsedSeconds(start, 121000), 120);
  assert.equal(resultAt(121000), "GAMEEND-PASS");
  assert.equal(gates.postEndgame, "NOT RUN");
  assert.equal(gates.saveCompatibility, "NOT RUN");
});

test("终局后确认回归才判 FAIL，确认不足保持 NOT RUN", () => {
  const short = buildGateSummary({
    gameEnd: true,
    gameEndWallSeconds: 9000,
    totalWallSeconds: 9060,
    maxWallSeconds: 10800,
    confirmSeconds: 60,
    requiredConfirmSeconds: 120,
    confirmRegressions: 0,
    firstRealityWallSeconds: 4300,
  });
  assert.equal(short.postEndgame, "NOT RUN");
  assert.equal(short.endgame, "PASS");
  assert.equal(short.saveCompatibility, "NOT RUN");
  assert.equal(overallResult(short, {
    gameEnd: true,
    totalWallSeconds: 9060,
    maxWallSeconds: 10800,
    confirmSeconds: 60,
    requiredConfirmSeconds: 120,
  }), "GAMEEND-CONFIRMATION-INCOMPLETE");
  const regressed = buildGateSummary({
    gameEnd: true,
    gameEndWallSeconds: 9000,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    confirmSeconds: 120,
    requiredConfirmSeconds: 120,
    confirmRegressions: 1,
    firstRealityWallSeconds: 4300,
  });
  assert.equal(regressed.postEndgame, "FAIL");
});

test("终局后稳定性须同时取得持续观察和实际重载的证据", () => {
  const evidence = {
    gameEnd: true, gameEndWallSeconds: 10_000, totalWallSeconds: 10_130, maxWallSeconds: 10_800,
    confirmSeconds: 120, requiredConfirmSeconds: 120, confirmRegressions: 0, firstRealityWallSeconds: 4_300,
  };
  assert.equal(buildGateSummary(evidence).postEndgame, "NOT RUN");
  assert.equal(buildGateSummary({ ...evidence, postEndgameReload: "PASS" }).postEndgame, "PASS");
  assert.equal(buildGateSummary({ ...evidence, postEndgameReload: "PASS", confirmSeconds: 119 }).postEndgame, "NOT RUN");
  const failedReload = buildGateSummary({ ...evidence, postEndgameReload: "FAIL" });
  assert.equal(failedReload.postEndgame, "FAIL");
  assert.equal(failedReload.endgame, "PASS");
  assert.equal(overallResult(failedReload, evidence), "POST-ENDGAME-FAIL");
  assert.equal(failedReload.saveCompatibility, "NOT RUN");
});

test("运行错误必须覆盖 GAMEEND-PASS", () => {
  const gates = buildGateSummary({
    gameEnd: true,
    gameEndWallSeconds: 9000,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    confirmSeconds: 120,
    confirmRegressions: 0,
    firstRealityWallSeconds: 4300,
  });
  assert.equal(overallResult(gates, {
    gameEnd: true,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    errorCount: 1,
  }), "RUNTIME-ERROR");
});

test("终局后稳定性回退必须覆盖 GAMEEND-PASS", () => {
  const gates = buildGateSummary({
    gameEnd: true,
    gameEndWallSeconds: 9000,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
    confirmSeconds: 120,
    confirmRegressions: 1,
    firstRealityWallSeconds: 4300,
  });
  assert.equal(gates.postEndgame, "FAIL");
  assert.equal(overallResult(gates, {
    gameEnd: true,
    totalWallSeconds: 9120,
    maxWallSeconds: 10800,
  }), "POST-ENDGAME-FAIL");
});

test("CLI 时间参数必须为正有限数", () => {
  assert.throws(() => validateRunnerOptions({
    maxMinutes: 180,
    sampleMs: Number.NaN,
    shotMs: 60000,
    confirmSeconds: 120,
  }), /--sample-ms/);
  assert.throws(() => validateRunnerOptions({
    maxMinutes: 180,
    sampleMs: 10000,
    shotMs: 0,
    confirmSeconds: 120,
  }), /--shot-ms/);
  assert.throws(() => validateRunnerOptions({
    maxMinutes: 180,
    sampleMs: 10000,
    shotMs: 60000,
    confirmSeconds: Infinity,
  }), /--confirm-sec/);
});
