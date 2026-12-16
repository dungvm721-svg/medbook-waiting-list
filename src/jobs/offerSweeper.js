const offerEngineService = require("../services/offerEngineService");

const DEFAULT_SWEEP_INTERVAL_MS = 30000;

function resolveSweepIntervalMs() {
  const parsed = Number.parseInt(process.env.OFFER_SWEEP_INTERVAL_MS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SWEEP_INTERVAL_MS;
}

let timer = null;
let isRunning = false;

async function runTick() {
  if (isRunning) return;
  isRunning = true;
  try {
    await offerEngineService.sweepExpiredOffers();
  } catch (error) {
    console.error("[offerSweeper] Lỗi quét đề xuất hết hạn:", error);
  } finally {
    isRunning = false;
  }
}

function start() {
  if (timer) return;
  const intervalMs = resolveSweepIntervalMs();
  timer = setInterval(runTick, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
}

function stop() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, runTick };
