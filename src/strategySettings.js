import fs from "node:fs";
import path from "node:path";
import { UNIFIED_MODEL } from "./analysis.js";

const DEFAULT_SETTINGS = {
  sensitivity: 4,
  targetR: 2,
  model: UNIFIED_MODEL
};

export class StrategySettingsStore {
  constructor({ filePath = path.join(process.cwd(), "data", "strategy-settings.json") } = {}) {
    this.filePath = filePath;
    this.settings = { ...DEFAULT_SETTINGS };
    this.load();
  }

  snapshot() {
    return { ...this.settings };
  }

  update(input = {}) {
    this.settings = normalizeStrategySettings(input, this.settings);
    this.persist();
    return this.snapshot();
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.settings = normalizeStrategySettings(data, DEFAULT_SETTINGS);
    } catch {
      this.persist();
    }
  }

  persist() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.settings, null, 2));
  }
}

export function normalizeStrategySettings(input = {}, fallback = DEFAULT_SETTINGS) {
  const hasSensitivity = Object.hasOwn(input, "sensitivity");
  const hasTargetR = Object.hasOwn(input, "targetR") || Object.hasOwn(input, "minRr");
  return {
    sensitivity: sanitizeSensitivity(hasSensitivity ? input.sensitivity : fallback.sensitivity),
    targetR: sanitizeTargetR(hasTargetR ? input.targetR ?? input.minRr : fallback.targetR),
    model: UNIFIED_MODEL
  };
}

export function sanitizeSensitivity(value) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return DEFAULT_SETTINGS.sensitivity;
  return Math.min(Math.max(number, 1), 5);
}

export function sanitizeTargetR(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_SETTINGS.targetR;
  return Math.round(Math.min(Math.max(number, 1), 5) * 10) / 10;
}
