#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { _android, chromium } from "@playwright/test";
import { connectAndroidWebView, readAndroidApplicationPid, withTimeout } from "./connect_android_webview.mjs";
import { verifyAndroidWebViewWasm, verifyLoadedHostingWasm } from "./verify_android_webview_wasm.mjs";
import {
  buildGateSummary,
  CHECKPOINT_INTERVAL_SECONDS,
  classifyFirstReality,
  confirmationElapsedSeconds,
  MAX_CONTINUITY_GAP_SECONDS,
  nextCheckpointSlot,
  overallResult,
  REALITY_STAGE_DEADLINE_SECONDS,
  recordCheckpointExport,
  recordContinuityCheck,
  recordOfflineProgress,
  recordPageContinuity,
  quarantineRuntimeGates,
  validateRunnerOptions,
} from "./web-full-run-policy.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const OUT = path.resolve(arg(
  "out",
  path.join(REPO, "reports", "R124", `网页完整运行-${stamp()}`),
));
const MAX_MIN = Number(arg("max-min", 10));
const SAMPLE_MS = Number(arg("sample-ms", 10_000));
const SHOT_MS = Number(arg("shot-ms", 60_000));
const CONFIRM_SEC = Number(arg("confirm-sec", 120));
const HOSTING_BACKEND = arg("hosting-backend", "default");
const WEB_ROOT = path.resolve(arg("web-root", REPO));
const ANDROID_RECEIPT = arg("android-receipt", null);
const MAX_WALL_SEC = MAX_MIN * 60;
const STOP_FILE_ARG = arg("stop-file", null);
const STOP_FILE = STOP_FILE_ARG ? path.resolve(STOP_FILE_ARG) : null;
const SHOTS = path.join(OUT, "截图");
const CHECKPOINTS = path.join(OUT, "存档快照");
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(CHECKPOINTS, { recursive: true });

function stamp() {
  const date = new Date();
  const pad = value => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function iso(timestamp = Date.now()) {
  return new Date(timestamp).toISOString();
}

function gitValue(args) {
  try {
    return execFileSync("git", args, {
      cwd: REPO,
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  } catch {
    return null;
  }
}

const summary = {
  runId: path.basename(OUT),
  source: {
    repo: REPO,
    sha: gitValue(["rev-parse", "HEAD"]),
    branch: gitValue(["rev-parse", "--abbrev-ref", "HEAD"]),
    dirtyTracked: gitValue(["status", "--porcelain", "--untracked-files=no"]),
  },
  environment: {
    platform: ANDROID_RECEIPT ? "android-webview" : "web",
    host: os.hostname(),
    node: process.version,
    browser: null,
    viewport: { width: 412, height: 915 },
    mobile: true,
    hasTouch: true,
    actionsRunId: process.env.GITHUB_RUN_ID ?? null,
    actionsRunAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  },
  runConfiguration: {
    hostingBackend: HOSTING_BACKEND,
    wasmSha256: null,
    sampleMs: SAMPLE_MS,
    checkpointIntervalSeconds: CHECKPOINT_INTERVAL_SECONDS,
  },
  timing: {
    startIso: null,
    endIso: null,
    totalWallSeconds: null,
    maxWallSeconds: MAX_WALL_SEC,
  },
  freshness: {},
  events: [],
  samples: 0,
  screenshots: 0,
  runtimeErrors: [],
  consoleErrors: [],
  checkpoints: [],
  continuity: {
    maxAllowedDivergenceSeconds: MAX_CONTINUITY_GAP_SECONDS,
    maxObservedDivergenceSeconds: 0,
    offlineTimeUsedMs: null,
    offlineTimeUsedSeconds: null,
    breaks: [],
  },
  stopFile: STOP_FILE,
  confirm: { requiredSeconds: CONFIRM_SEC, observedSeconds: 0, regressions: 0 },
  gates: null,
  result: "NOT RUN",
  resultReason: null,
};
const samplesPath = path.join(OUT, "samples.jsonl");
const summaryPath = path.join(OUT, "summary.json");
const logPath = path.join(OUT, "run.log");
let startedMonotonic = performance.now();
let gameStartMonotonic = null;
let browser = null;
let androidDevice = null;
let context = null;
let page = null;
let server = null;
let stopping = false;
let gameEndAt = null;
let lastShotAt = 0;
let lastEventCount = 0;
let confirmStartedAt = null;
let lastSampleProgress = null;
let lastProgressAt = 0;

function log(...parts) {
  const line = `[${iso()}] ${parts.join(" ")}`;
  console.log(line);
  fs.appendFileSync(logPath, `${line}\n`);
}

function wallSeconds(monotonic = performance.now()) {
  const base = gameStartMonotonic ?? startedMonotonic;
  return Math.round((monotonic - base) / 100) / 10;
}

function writeSummary() {
  const next = `${summaryPath}.tmp`;
  fs.writeFileSync(next, `${JSON.stringify(summary, null, 2)}\n`);
  fs.renameSync(next, summaryPath);
}

function initPageProbe({ startOffsetMs = 0, realityDeadlineSeconds }) {
  const monotonicStart = performance.now() - startOffsetMs;
  window.__r124 = {
    t0: Date.now() - startOffsetMs,
    storageAtStart: [],
    events: [],
    birth: null,
    last: null,
    lastHeartbeatAt: Date.now(),
    maxHeartbeatGapMs: 0,
    offlineCatchupSeen: null,
    missedReality: null,
  };
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      window.__r124.storageAtStart.push(localStorage.key(i));
    }
  } catch {
    window.__r124.storageAtStart = ["ERR"];
  }

  const add = (key, value) => {
    if (window.__r124.events.some(event => event.key === key)) return;
    window.__r124.events.push({
      key,
      value,
      wallSeconds: Math.round((Date.now() - window.__r124.t0) / 100) / 10,
      iso: new Date().toISOString(),
    });
  };
  const log10 = value => {
    try {
      const result = Number(value.log10());
      return Number.isFinite(result) ? result : null;
    } catch {
      return null;
    }
  };
  const number = value => {
    if (value === null || value === undefined) return null;
    const result = Number(value);
    return Number.isFinite(result) ? result : null;
  };
  const isModalVisible = modal => {
    try {
      if (typeof modal.checkVisibility === "function") {
        return modal.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
      }
    } catch {
      // Some WebViews expose the method but cannot use it.
    }
    try {
      if (modal.getClientRects().length === 0) return false;
      const style = window.getComputedStyle(modal);
      if (style.visibility !== "visible") return false;
      for (let element = modal; element; element = element.parentElement) {
        const ancestorStyle = element === modal ? style : window.getComputedStyle(element);
        if (ancestorStyle.opacity === "0" ||
          (element !== modal && ancestorStyle.contentVisibility === "hidden")) return false;
      }
      return true;
    } catch {
      // A broken candidate must not prevent the next snapshot.
      return false;
    }
  };

  setInterval(() => {
    const heartbeatAt = Date.now();
    const heartbeatGapMs = Math.max(0, heartbeatAt - window.__r124.lastHeartbeatAt);
    window.__r124.lastHeartbeatAt = heartbeatAt;
    window.__r124.maxHeartbeatGapMs = Math.max(
      window.__r124.maxHeartbeatGapMs,
      heartbeatGapMs,
    );
    try {
      const p = window.player;
      if (!p) return;
      const pageWallSeconds = Math.round((heartbeatAt - window.__r124.t0) / 100) / 10;
      const pageMonotonicSeconds = Math.round(performance.now() / 100) / 10;
      if (!window.__r124.offlineCatchupSeen) {
        const modals = document.querySelectorAll("[data-v-modal-progress-bar], .c-modal-message");
        const modal = Array.from(modals).find(candidate =>
          /离线进度模拟|在你离开的/.test(candidate.textContent ?? "") && isModalVisible(candidate));
        if (modal) {
          window.__r124.offlineCatchupSeen = {
            wallSeconds: pageWallSeconds,
            catchupSeconds: null,
            text: modal.textContent.slice(0, 500),
            iso: new Date(heartbeatAt).toISOString(),
          };
        }
      }
      const snapshot = {
        wallSeconds: pageWallSeconds,
        pageWallSeconds,
        pageMonotonicSeconds,
        heartbeatGapMs,
        maxHeartbeatGapMs: window.__r124.maxHeartbeatGapMs,
        offlineCatchupSeen: window.__r124.offlineCatchupSeen,
        realities: number(p.realities),
        newPrestigeState: p.realities === 0 && p.eternities?.eq(0) === true
          && p.infinities?.eq(0) === true && p.infinitiesBanked?.eq(0) === true,
        eternitiesLog10: log10(p.eternities),
        infinitiesLog10: log10(window.Currency?.infinitiesTotal?.value),
        break: p.break === true,
        gameEnd: p.isGameEnd === true,
        activeCelestials: ["teresa", "effarig", "enslaved", "v", "ra", "laitela"]
          .filter(name => p.celestials?.[name]?.run === true),
        pelleDoomed: p.celestials?.pelle?.doomed === true,
        pelleRiftMilestones: number(window.PelleRifts?.totalMilestones?.()),
        galaxyGeneratorPhase: number(p.celestials?.pelle?.galaxyGenerator?.phase),
        antimatterLog10: log10(p.antimatter),
        infinityPointsLog10: log10(window.Currency?.infinityPoints?.value),
        eternityPointsLog10: log10(window.Currency?.eternityPoints?.value),
        dimensionBoosts: number(p.dimensionBoosts),
        galaxies: number(p.galaxies),
        speed: number(window.GameSpeed?.factor),
        visibility: document.visibilityState,
        offlineTimeUsed: number(p.speedrun?.offlineTimeUsed),
        canEternity: window.Player?.canEternity === true,
        eternityGoalLog10: log10(window.Player?.eternityGoal),
        thisEternityMaxIPLog10: log10(p.records?.thisEternity?.maxIP),
        noEternitiesYet: p.requirementChecks?.reality?.noEternities === true,
        realityGate: (() => {
          try {
            if (!window.TimeStudy || !window.EternityChallenge) return null;
            return {
              available: window.isRealityAvailable?.() === true,
              realityStudy: window.TimeStudy.reality?.isBought === true,
              maxEPExponent: number(p.records?.thisReality?.maxEP?.exponent),
              maxTheoremsLog10: log10(p.timestudy?.maxTheorem),
              dilationStudies: Array.isArray(p.dilation?.studies) ? [...p.dilation.studies] : null,
              eternityChallenges: Array.from({ length: 12 }, (_, index) =>
                number(window.EternityChallenge(index + 1).completions)),
              activeEternityChallenge: number(p.challenge?.eternity?.current),
            };
          } catch {
            return null;
          }
        })(),
        autobuyersOn: p.auto?.autobuyersOn === true,
        crunchAutobuyer: {
          isActive: p.auto?.bigCrunch?.isActive === true,
          mode: number(p.auto?.bigCrunch?.mode),
          time: number(p.auto?.bigCrunch?.time),
          canCrunch: window.Player?.canCrunch === true,
          infinityRealTimeSeconds: number(window.Time?.thisInfinityRealTime?.totalSeconds),
        },
        eternityAutobuyer: (() => {
          try {
            const buyer = p.auto?.eternity;
            return {
              isActive: buyer?.isActive === true,
              isUnlocked: window.Autobuyer?.eternity?.isUnlocked === true,
              mode: number(buyer?.mode),
              amountLog10: log10(buyer?.amount),
              xHighestLog10: log10(buyer?.xHighest),
              time: number(buyer?.time),
            };
          } catch {
            return null;
          }
        })(),
        eternityAutomation: (() => {
          try {
            const automation = window.OrekiEternityAutomation;
            if (!automation) return null;
            return {
              active: automation.active === true,
              eternityResetActive: automation.eternityResetActive === true,
              ecEntryPending: automation.ecEntryPending(),
              noopReason: automation.noopReason("eternity"),
              firstEternityEverSeen: automation._firstEternityEverSeen === true,
              freshSessionBootstrap: automation._freshSessionBootstrap === true,
              adopted: automation._eternityAutobuyerAdopted === true,
              userClosed: automation._eternityAutoUserClosed === true,
              lastError: automation._lastError || null,
            };
          } catch {
            return null;
          }
        })(),
        executor: (() => {
          try {
            const state = window.OrekiSmartExecutor?.debugState?.();
            if (!state) return null;
            return {
              enabled: state.enabled === true,
              backend: state.hosting?.backend ?? null,
              intervalSec: number(state.intervalSec),
              eternityStageAllowed: state.eternityStageAllowed === true,
              stalledSec: number(state.stalledSec),
              attemptCount: number(state.attemptCount),
              attemptSeq: number(state.attemptSeq),
              actionCount: number(state.actionCount),
              lastExecAgoSec: number(state.lastExecAgoSec),
              lastBeatAt: number(state.lastBeatAt),
              frameActed: state.frameActed === true,
              noopSkips: number(state.noopSkips),
              taskLastAttemptSeq: state.taskLastAttemptSeq || null,
              beat: state.beat || null,
              idle: state.idle || null,
              lastResult: state.lastResult || null,
              noAction: state.noAction || null,
              lastNoopReason: state.lastNoopReason || null,
              lastError: state.lastError || null,
              execLog: Array.isArray(state.execLog) ? state.execLog.slice(-8) : [],
            };
          } catch {
            return null;
          }
        })(),
      };
      if (!window.__r124.birth) window.__r124.birth = { ...snapshot };
      window.__r124.last = snapshot;
      const observedSeconds = Math.min(pageWallSeconds, (performance.now() - monotonicStart) / 1000);
      if (!window.__r124.missedReality && observedSeconds > realityDeadlineSeconds && snapshot.realities === 0) {
        let encoded = null;
        try {
          encoded = window.GameSaveSerializer?.serialize(p) ?? null;
        } catch (error) {
          encoded = "ERROR: " + String(error?.message || error);
        }
        window.__r124.missedReality = { save: encoded, last: snapshot, wallSeconds: observedSeconds };
      }
      if (snapshot.break) add("break", snapshot.break);
      if (snapshot.infinitiesLog10 !== null && snapshot.infinitiesLog10 >= 0) {
        add("infinity", snapshot.infinitiesLog10);
      }
      if (snapshot.eternitiesLog10 !== null && snapshot.eternitiesLog10 >= 0) {
        add("eternity", snapshot.eternitiesLog10);
      }
      if (snapshot.realities !== null && snapshot.realities >= 1) {
        add("reality", snapshot.realities);
      }
      for (const name of snapshot.activeCelestials) add(`celestial-${name}`, true);
      if (snapshot.pelleDoomed) add("pelle-doomed", true);
      if (snapshot.galaxyGeneratorPhase > 0) {
        add(`galaxy-generator-${snapshot.galaxyGeneratorPhase}`, snapshot.galaxyGeneratorPhase);
      }
      if (snapshot.gameEnd) add("gameEnd", true);
    } catch (error) {
      window.__r124.probeError = String(error?.message || error);
    }
  }, 50);
}

function startServer(root) {
  const siteRoot = fs.realpathSync(root);
  const isInsideSite = file => {
    const relative = path.relative(siteRoot, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
  };
  return new Promise((resolve, reject) => {
    const instance = http.createServer(async (request, response) => {
      let relative;
      try {
        relative = decodeURIComponent(String(request.url || "/").split("?")[0]);
        if (!relative.startsWith("/") || relative.includes("\0")) throw new URIError("无效请求路径");
      } catch {
        response.writeHead(400).end("400");
        return;
      }
      if (relative.endsWith("/")) relative += "index.html";
      const target = path.resolve(siteRoot, `.${relative}`);
      if (!isInsideSite(target)) {
        response.writeHead(403).end("403");
        return;
      }
      let realFile;
      try {
        realFile = await fs.promises.realpath(target);
        // 文件系统解析同时覆盖符号链接和 Windows 目录联接。
        if (!isInsideSite(realFile)) {
          response.writeHead(403).end("403");
          return;
        }
        if (!(await fs.promises.stat(realFile)).isFile()) throw new Error("非普通站点文件");
      } catch {
        response.writeHead(404).end("404");
        return;
      }
      const source = fs.createReadStream(realFile);
      source.once("error", error => response.destroy(error));
      source.once("open", () => {
        response.writeHead(200, {
          "Content-Type": mime[path.extname(target).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "no-store",
        });
        source.pipe(response);
      });
      response.once("close", () => source.destroy());
    });
    instance.once("error", reject);
    instance.listen(0, "127.0.0.1", () => resolve(instance));
  });
}

async function screenshot(name) {
  try {
    await page.screenshot({
      path: path.join(SHOTS, `${name}.png`),
      type: "png",
      timeout: 30_000,
    });
    summary.screenshots += 1;
    lastShotAt = Date.now();
  } catch (error) {
    summary.runtimeErrors.push(`screenshot ${name}: ${String(error?.message || error)}`);
  }
}

async function dismissMessageModal() {
  try {
    const modal = page.locator(".c-modal-message");
    if (!(await modal.isVisible())) return;
    const button = modal.locator(".c-modal__confirm-btn").last();
    if (await button.isVisible()) await button.click({ timeout: 3000 });
  } catch {
    // Message modals are presentation-only for this run; game state remains authoritative.
  }
}

async function readPage(probe, argument) {
  return withTimeout(() => page.evaluate(probe, argument), 60_000, "页面探针");
}

async function persistCheckpoint(reason, capturedCheckpoint) {
  if (!page) return null;
  try {
    const checkpoint = capturedCheckpoint ?? await readPage(() => {
      let save = null;
      try {
        // 直接序列化，不改变正在运行的 speedrun 标记或写入浏览器存档。
        if (globalThis.player) save = globalThis.GameSaveSerializer?.serialize(globalThis.player) ?? null;
      } catch (error) {
        save = `ERROR: ${String(error?.message || error)}`;
      }
      return { save, last: globalThis.__r124?.last ?? null };
    });
    const exportError = recordCheckpointExport(summary, reason, checkpoint);
    const base = `${String(summary.checkpoints.length + 1).padStart(2, "0")}-${reason}`;
    const jsonPath = path.join(CHECKPOINTS, `${base}.json`);
    const savePath = path.join(CHECKPOINTS, `${base}.txt`);
    let sha256 = null;
    if (!exportError) {
      fs.writeFileSync(savePath, checkpoint.save, { flag: "wx" });
      sha256 = createHash("sha256").update(checkpoint.save).digest("hex");
    }
    const metadata = {
      reason, sourceSha: summary.source.sha, wallSeconds: checkpoint.wallSeconds ?? wallSeconds(), last: checkpoint.last,
      exportedSave: !exportError, save: exportError ? null : path.basename(savePath), sha256, exportError,
    };
    const temporaryMetadataPath = `${jsonPath}.tmp`;
    fs.writeFileSync(temporaryMetadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(temporaryMetadataPath, jsonPath);
    summary.checkpoints.push({
      ...metadata,
      json: jsonPath,
    });
    writeSummary();
    return jsonPath;
  } catch (error) {
    summary.runtimeErrors.push(`checkpoint ${reason}: ${String(error?.message || error)}`);
    return null;
  }
}

async function collect() {
  const { missedReality, ...current } = await readPage(() => {
    const { player: save, __r124: probe } = window;
    const sampleEc2 = save?.challenge?.eternity?.current === 2;
    const log10 = amount => {
      const exponent = amount?.log10?.();
      return Number.isFinite(exponent) ? exponent : null;
    };
    return {
      missedReality: probe.missedReality,
      events: probe.events,
      birth: probe.birth || null,
      last: probe.last,
      storageAtStart: probe.storageAtStart,
      probeError: probe.probeError || null,
      visibility: document.visibilityState,
      ec2: sampleEc2 ? {
        studies: [...save.timestudy.studies],
        timeDimensionsBought: save.dimensions.time.map(dimension => dimension.bought),
        peakAntimatterLog10: log10(save.records.thisEternity.maxAM),
        recentCrunches: save.records.recentInfinities
          .filter(([, wallMs]) => wallMs < Number.MAX_VALUE)
          .map(([_time, wallMs, gainedIP, _count, challenge]) => ({ wallMs, gainedIPLog10: log10(gainedIP), challenge })),
      } : null,
    };
  });
  const sample = {
    wallSeconds: wallSeconds(),
    ...current,
  };
  const state = current.last;
  const progress = JSON.stringify([
    current.events.length, state?.antimatterLog10, state?.infinityPointsLog10, state?.eternityPointsLog10,
    state?.dimensionBoosts, state?.galaxies, state?.realities, state?.eternitiesLog10, state?.infinitiesLog10,
    state?.realityGate, state?.activeCelestials, state?.pelleRiftMilestones, state?.galaxyGeneratorPhase,
  ]);
  if (progress !== lastSampleProgress) {
    lastSampleProgress = progress;
    lastProgressAt = sample.wallSeconds;
  }
  sample.secondsWithoutObservedProgress = Math.round(sample.wallSeconds - lastProgressAt);
  sample.pacingWindow = [30, 75, 130, 165, 180].findIndex(minutes => sample.wallSeconds < minutes * 60) + 1 || null;
  summary.progress = {
    wallSeconds: sample.wallSeconds,
    pacingWindow: sample.pacingWindow,
    secondsWithoutObservedProgress: sample.secondsWithoutObservedProgress,
    scheduler: state?.executor && {
      enabled: state.executor.enabled,
      backend: state.executor.backend,
      intervalSec: state.executor.intervalSec,
      actionCount: state.executor.actionCount,
    },
  };
  fs.appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`);
  summary.samples += 1;
  summary.events = current.events;
  summary.freshness = {
    storageAtStart: current.storageAtStart,
    birth: current.birth,
    verified: (ANDROID_RECEIPT ? summary.android?.freshInstall === true : current.storageAtStart.length === 0)
      && current.birth?.break === false && current.birth?.gameEnd === false
      && current.birth?.newPrestigeState === true,
  };
  if (!summary.freshness.verified) throw new Error("无法证明从空存储的新档开始");
  const effectiveBackend = current.last?.executor?.backend;
  if (HOSTING_BACKEND === "wasm" && effectiveBackend !== "wasm") {
    throw new Error("请求 WASM 托管节拍，但页面未使用 WASM 或已回退");
  }
  if (current.probeError) summary.runtimeErrors.push(`page-probe: ${current.probeError}`);
  recordOfflineProgress(summary, current.last);
  recordPageContinuity(summary, current.last, sample.wallSeconds);

  const firstReality = current.events.find(event => event.key === "reality");
  if (firstReality) summary.timing.firstRealityWallSeconds = firstReality.wallSeconds;
  const gameEnd = current.events.find(event => event.key === "gameEnd");
  if (gameEnd && gameEndAt === null) {
    gameEndAt = performance.now();
    summary.timing.gameEndWallSeconds = gameEnd.wallSeconds;
    log("首次原版 gameEnd", JSON.stringify(gameEnd));
  }
  if (current.events.length > lastEventCount) {
    for (const event of current.events.slice(lastEventCount)) log("里程碑", JSON.stringify(event));
    lastEventCount = current.events.length;
    await screenshot(`事件-${lastEventCount}-${current.events.at(-1).key}`);
  }
  if (Date.now() - lastShotAt >= SHOT_MS) {
    await screenshot(`进度-${Math.round(wallSeconds())}秒`);
  }
  await dismissMessageModal();
  writeSummary();
  return { ...sample, missedReality };
}

async function recordMissedReality(checkpoint) {
  if (!checkpoint || summary.runtimeErrors.length > 0) return null;
  const path = await persistCheckpoint("错过现实阶段", checkpoint);
  if (!path || summary.checkpoints.at(-1)?.exportedSave !== true) return null;
  return { wallSeconds: checkpoint.wallSeconds, realities: 0 };
}

async function verifyWebEndgameReload() {
  let saved = null;
  try {
    saved = await readPage(() => {
      const { GameStorage, GameSaveSerializer, player, GameEnd } = window;
      const root = GameSaveSerializer.deserialize(localStorage.getItem(GameStorage.localStorageKey));
      const stored = root?.saves?.[root.current];
      if (player.isGameEnd !== true || GameEnd.hasReachedOriginalEnd !== true ||
          root?.current !== GameStorage.currentSlot || stored?.isGameEnd !== true ||
          !Number.isFinite(stored.records?.gameCreatedTime) ||
          stored.records.gameCreatedTime !== player.records.gameCreatedTime) {
        throw new Error("终局未在当前游戏槽位持久化");
      }
      return {
        slot: root.current,
        createdAt: stored.records.gameCreatedTime,
        pelleTotalAntimatter: String(stored.celestials.pelle.records.totalAntimatter),
      };
    });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForFunction(() => window.__r124?.birth && window.GameStorage?.saves && window.GameEnd,
      null, { timeout: 30_000 });
    const restored = await readPage(expected => {
      const { player, GameStorage, GameEnd } = window;
      return {
        sameSlot: GameStorage.currentSlot === expected.slot && GameStorage.saves[expected.slot] === player,
        sameSave: player.records.gameCreatedTime === expected.createdAt,
        completed: player.isGameEnd === true && GameEnd.hasReachedOriginalEnd === true,
        preservedProgress: player.celestials.pelle.records.totalAntimatter.gte(expected.pelleTotalAntimatter),
      };
    }, saved);
    return { status: Object.values(restored).every(value => value === true) ? "PASS" : "FAIL", saved, restored };
  } catch (error) {
    return { status: "FAIL", saved, reason: String(error?.message || error) };
  }
}

async function main() {
  validateRunnerOptions({
    maxMinutes: MAX_MIN,
    sampleMs: SAMPLE_MS,
    shotMs: SHOT_MS,
    confirmSeconds: CONFIRM_SEC,
  });
  if (!["default", "wasm"].includes(HOSTING_BACKEND)) throw new Error("无效的托管节拍配置");
  if (ANDROID_RECEIPT) {
    if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted"
        || process.env.RUNNER_OS !== "Linux" || HOSTING_BACKEND !== "wasm") {
      throw new Error("Android 运行只允许使用托管 Linux Runner 的 WASM 测试包");
    }
    const receipt = JSON.parse(fs.readFileSync(ANDROID_RECEIPT, "utf8"));
    const applicationId = "net.oreki.antimatterdimensions.debug";
    if (receipt.sourceSha !== summary.source.sha || !/^[a-f0-9]{64}$/.test(receipt.apkSha256)
        || !/^[a-f0-9]{64}$/.test(receipt.wasmSha256)
        || receipt.applicationId !== applicationId || receipt.serial !== "emulator-5554"
        || receipt.freshInstall !== true || !receipt.activity.startsWith(`${applicationId}/`)) {
      throw new Error("Android 新装回执不符合当前源码及候选契约");
    }
    summary.android = receipt;
    const devices = await withTimeout(() => _android.devices(), 30_000, "枚举 Android 测试设备");
    if (devices.length !== 1 || devices[0].serial() !== receipt.serial) {
      throw new Error("仅允许连接本次托管作业启动的模拟器");
    }
    [androidDevice] = devices;
  } else if (HOSTING_BACKEND === "wasm") {
    const wasm = fs.readFileSync(path.join(WEB_ROOT, "public", "oreki-core.wasm"));
    summary.runConfiguration.wasmSha256 = createHash("sha256").update(wasm).digest("hex");
    // 与发布构建共用阶段包时，验收默认入口，并绑定同一个源码和 WASM 摘要。
    if (WEB_ROOT !== REPO) {
      const receipt = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "release.json"), "utf8"));
      if (receipt.source_sha !== summary.source.sha ||
          receipt.wasm_sha256 !== summary.runConfiguration.wasmSha256) {
        throw new Error("静态制品的源码或 WASM 摘要与长跑配置不符");
      }
    }
  }
  log("启动 Web 完整运行器", JSON.stringify({ REPO, OUT, MAX_MIN, SAMPLE_MS, HOSTING_BACKEND }));
  let base;
  if (!androidDevice) {
    server = await startServer(WEB_ROOT);
    base = new URL(`http://127.0.0.1:${server.address().port}/index.html`);
    if (HOSTING_BACKEND === "wasm" && WEB_ROOT === REPO) base.searchParams.set("oreki-hosting-clock", "wasm");

    browser = await chromium.launch({
      headless: true,
      args: [
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-features=CalculateNativeWinOcclusion",
        "--mute-audio",
        "--no-sandbox",
        "--disable-dev-shm-usage",
      ],
    });
    summary.environment.browser = browser.version();
    context = await browser.newContext({
      viewport: summary.environment.viewport,
      deviceScaleFactor: 2.625,
      isMobile: true,
      hasTouch: true,
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) "
        + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36",
    });
    await context.addInitScript(initPageProbe, { realityDeadlineSeconds: REALITY_STAGE_DEADLINE_SECONDS });
    page = await context.newPage();
  }

  const t0 = Date.now();
  gameStartMonotonic = performance.now();
  startedMonotonic = gameStartMonotonic;
  summary.timing.startIso = iso(t0);
  let continuityPrevious = {
    wallMs: t0,
    monotonicMs: gameStartMonotonic,
  };
  if (androidDevice) {
    const { serial, activity, applicationId } = summary.android;
    const launch = execFileSync("adb", ["-s", serial, "shell", "am", "start", "-W", "-n", activity],
      { encoding: "utf8", timeout: 40_000 });
    if (!/^Status: ok\r?$/m.test(launch)) throw new Error("Android 首次启动失败");
    log("Android 候选已启动，正在连接当前进程的 WebView");
    const pid = readAndroidApplicationPid(androidDevice, applicationId);
    page = await connectAndroidWebView(androidDevice, applicationId, pid);
    log("Android WebView 已连接，正在初始化新档探针");
    summary.environment.browser = await readPage(() => navigator.userAgent);
    summary.environment.viewport = await readPage(() => ({ width: innerWidth, height: innerHeight }));
    await readPage(initPageProbe, {
      startOffsetMs: performance.now() - gameStartMonotonic,
      realityDeadlineSeconds: REALITY_STAGE_DEADLINE_SECONDS,
    });
  }
  page.on("pageerror", error => summary.runtimeErrors.push(`pageerror: ${error.message}`));
  page.on("console", message => {
    if (message.type() === "error") summary.consoleErrors.push(message.text());
  });
  if (base) await page.goto(base.href, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.waitForFunction(
    () => window.__r124?.birth && window.OrekiSmartExecutor,
    null,
    { timeout: 120_000 },
  );
  if (androidDevice) {
    summary.runConfiguration.wasmSha256 = await withTimeout(
      () => verifyAndroidWebViewWasm(page, summary.android.wasmSha256), 60_000, "核验 Android WASM 制品");
    log("Android 新档探针与 WASM 制品已就绪");
  } else if (HOSTING_BACKEND === "wasm") {
    summary.runConfiguration.wasmSha256 = await withTimeout(
      () => verifyLoadedHostingWasm(page, summary.runConfiguration.wasmSha256), 60_000, "核验浏览器已加载的 WASM 制品");
  }
  if (context) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    await page.bringToFront();
  }
  await screenshot("开局");

  let nextSampleAt = 0;
  let lastCheckpointSlot = 0;
  let 现实观测;
  while (!stopping) {
    const continuityCurrent = {
      wallMs: Date.now(),
      monotonicMs: performance.now(),
    };
    const continuityBreak = recordContinuityCheck(
      summary.continuity,
      continuityPrevious,
      continuityCurrent,
    );
    continuityPrevious = continuityCurrent;
    if (continuityBreak) {
      const message = "continuity-break: 墙钟推进 "
        + `${Math.round(continuityBreak.wallGapSeconds)} 秒，单调时钟仅推进 `
        + `${Math.round(continuityBreak.monotonicGapSeconds)} 秒；结果包含宿主暂停或离线补算`;
      summary.runtimeErrors.push(message);
      summary.resultReason = "运行期间发生宿主暂停或离线补算，本次前台连续跑次无效";
      stopping = true;
      break;
    }
    if (STOP_FILE && fs.existsSync(STOP_FILE)) {
      summary.resultReason = "检测到安全停止文件";
      stopping = true;
      break;
    }
    const elapsed = wallSeconds();
    if (elapsed >= nextSampleAt || (elapsed >= MAX_WALL_SEC && gameEndAt === null)) {
      const sample = await collect();
      nextSampleAt = elapsed + SAMPLE_MS / 1000;
      现实观测 ??= await recordMissedReality(sample.missedReality);
      const firstReality = classifyFirstReality(summary.timing.firstRealityWallSeconds, 现实观测);
      if (firstReality.status === "FAIL" && summary.runtimeErrors.length === 0) {
        const early = firstReality.reason === "first-reality-before-70-minutes";
        if (early) await persistCheckpoint("首次现实过早");
        stopping = true;
        summary.resultReason = early
          ? "首次 Reality 早于 70 分钟，停止无效长跑"
          : "超过第三阶段的 135 分钟容差时仍未完成首次 Reality，停止无效长跑";
      }
      if (!stopping) {
        const checkpointSlot = nextCheckpointSlot(elapsed, lastCheckpointSlot);
        if (checkpointSlot !== null) {
          lastCheckpointSlot = checkpointSlot;
          await persistCheckpoint(`周期检查点-${checkpointSlot}`);
        }
      }
      log("采样", JSON.stringify({
        wallSeconds: elapsed,
        pacingWindow: sample.pacingWindow,
        secondsWithoutObservedProgress: sample.secondsWithoutObservedProgress,
        events: sample.events.map(event => event.key),
        state: sample.last,
        ec2: sample.ec2,
      }));
      if (summary.runtimeErrors.length > 0) {
        summary.resultReason = summary.runtimeErrors[0];
        log("运行异常", summary.resultReason);
        stopping = true;
      }
    }
    if (!stopping && gameEndAt !== null) {
      if (confirmStartedAt === null) confirmStartedAt = performance.now();
      summary.confirm.observedSeconds = confirmationElapsedSeconds(confirmStartedAt, performance.now());
      const stillEnded = await readPage(() => window.player?.isGameEnd === true);
      if (!stillEnded) summary.confirm.regressions += 1;
      if (summary.confirm.observedSeconds >= CONFIRM_SEC) stopping = true;
    }
    if (!stopping && gameEndAt === null && wallSeconds() >= MAX_WALL_SEC) stopping = true;
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  const final = await collect();
  现实观测 ??= await recordMissedReality(final.missedReality);
  await persistCheckpoint("运行结束");
  const gameEnd = final.events.some(event => event.key === "gameEnd");
  await screenshot("结束");
  if (!androidDevice && gameEnd && summary.timing.gameEndWallSeconds <= MAX_WALL_SEC &&
      summary.confirm.observedSeconds >= CONFIRM_SEC && summary.confirm.regressions === 0 &&
      summary.runtimeErrors.length === 0) {
    summary.confirm.postEndgameReload = await verifyWebEndgameReload();
    log("重载实际终局存档", JSON.stringify(summary.confirm.postEndgameReload));
  }
  summary.timing.totalWallSeconds = wallSeconds();
  summary.timing.endIso = iso();
  summary.gates = buildGateSummary({
    gameEnd,
    gameEndWallSeconds: summary.timing.gameEndWallSeconds,
    totalWallSeconds: summary.timing.totalWallSeconds,
    maxWallSeconds: MAX_WALL_SEC,
    confirmSeconds: summary.confirm.observedSeconds,
    requiredConfirmSeconds: CONFIRM_SEC,
    confirmRegressions: summary.confirm.regressions,
    postEndgameReload: summary.confirm.postEndgameReload?.status,
    firstRealityWallSeconds: summary.timing.firstRealityWallSeconds,
    realityObservation: 现实观测,
  });
  summary.gates = quarantineRuntimeGates(summary.gates, summary.runtimeErrors.length);
  summary.result = overallResult(summary.gates, {
    gameEnd,
    totalWallSeconds: summary.timing.totalWallSeconds,
    maxWallSeconds: MAX_WALL_SEC,
    errorCount: summary.runtimeErrors.length,
    confirmSeconds: summary.confirm.observedSeconds,
    requiredConfirmSeconds: summary.confirm.requiredSeconds,
  });
  if (summary.result === "PACING-FAIL" && summary.gates.firstReality.reason === "reality-stage-deadline-missed") {
    summary.resultReason = "超过第三阶段的 135 分钟容差时仍未完成首次 Reality";
  }
  summary.resultReason ||= summary.runtimeErrors[0] || {
    "PACING-FAIL": summary.gates.firstReality.reason,
    "TIMEOUT-FAIL": "180 分钟真实墙钟内未达到游戏终局",
    "GAMEEND-FAIL": "游戏终局超出真实墙钟上限",
    "GAMEEND-CONFIRMATION-INCOMPLETE": "运行停止前未完成终局持续确认",
    "POST-ENDGAME-FAIL": summary.confirm.postEndgameReload?.status === "FAIL"
      ? (summary.confirm.postEndgameReload.reason ?? "重载后未保全同一存档的终局状态")
      : "终局确认期间发生状态回退",
    "STOPPED-NOT-RUN": "未完成新档通关，已停止观测",
    "GAMEEND-PASS": "真实墙钟上限内观察到原版终局",
  }[summary.result];
  writeSummary();
  process.exitCode = summary.result === "GAMEEND-PASS" ? 0 : 2;
  log("运行结束", JSON.stringify({
    result: summary.result,
    gates: summary.gates,
    events: summary.events,
  }));
}

async function cleanup() {
  if (androidDevice) {
    try {
      await withTimeout(() => androidDevice.close(), 15_000, "断开 Android 测试设备");
    } catch (error) {
      log("Android WebView 清理失败", error.message);
      process.exitCode = 2;
    }
  }
  try { await context?.close(); } catch { /* ignore */ }
  try { await browser?.close(); } catch { /* ignore */ }
  if (server) await new Promise(resolve => server.close(resolve));
}

process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

try {
  await main();
} catch (error) {
  summary.runtimeErrors.push(String(error?.stack || error));
  if (summary.timing.startIso !== null) {
    summary.gates ||= buildGateSummary({
      gameEnd: false,
      gameEndWallSeconds: null,
      totalWallSeconds: wallSeconds(),
      maxWallSeconds: MAX_WALL_SEC,
      confirmSeconds: summary.confirm.observedSeconds,
      requiredConfirmSeconds: CONFIRM_SEC,
      confirmRegressions: summary.confirm.regressions,
      firstRealityWallSeconds: summary.timing.firstRealityWallSeconds,
    });
    summary.gates = quarantineRuntimeGates(summary.gates, summary.runtimeErrors.length);
    summary.result = "RUNTIME-ERROR";
    process.exitCode = 2;
  } else {
    summary.result = "NOT RUN";
    process.exitCode = 1;
  }
  summary.resultReason = String(error?.message || error);
  writeSummary();
} finally {
  await cleanup();
  if (ANDROID_RECEIPT) {
    // 连接超时只会拒绝调用方的等待。若 ADB 或 Playwright 仍持有句柄，给日志
    // 和已原子写入的终态留出收尾时间，避免由外层长跑超时掩盖真正失败。
    setTimeout(() => process.exit(process.exitCode ?? 0), 5_000).unref();
  }
}
