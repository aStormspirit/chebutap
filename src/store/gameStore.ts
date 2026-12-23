import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BUILDINGS, KITCHEN_STORAGE_KEY, STORAGE_KEY, TASKS, TUTORIAL_STORAGE_KEY, UPGRADES } from '../data/content';
import type { FoodDef } from '../data/content';
import { isLocalSaveFrozen, markCloudReset } from '../lib/cloudSave';
import { upgradeCost } from '../lib/format';
import type { GameState } from '../types/game';

const BASE_MAX_ENERGY = 100;
const BASE_TAP = 1;
/** Seconds to restore 1 energy; each «Восстановление» level takes 1 s off. */
const BASE_REGEN_SECONDS = 60;
const REGEN_STEP_SECONDS = 1;
/** Energy per second at level 0: +1 a minute. */
const BASE_REGEN = 1 / BASE_REGEN_SECONDS;

function createInitialState(): GameState {
  return {
    soft: 0,
    hard: 0,
    paidGemsCredited: 0,
    energy: BASE_MAX_ENERGY,
    maxEnergy: BASE_MAX_ENERGY,
    tapPower: BASE_TAP,
    energyRegen: BASE_REGEN,
    totalTaps: 0,
    totalEarned: 0,
    totalServed: 0,
    upgradeLevels: { tap: 0, energy: 0, regen: 0 },
    buildingLevels: { stall: 0, bakery: 0, factory: 0, empire: 0 },
    completedTasks: [],
    taskProgress: {},
    boostMultiplier: 1,
    boostEndsAt: 0,
    lastTickAt: Date.now(),
  };
}

function loadState(): GameState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createInitialState();
    const parsed = JSON.parse(raw) as GameState;
    return { ...createInitialState(), ...parsed, lastTickAt: parsed.lastTickAt ?? Date.now() };
  } catch {
    return createInitialState();
  }
}

function deriveStats(state: GameState): Pick<GameState, 'tapPower' | 'maxEnergy' | 'energyRegen'> {
  const tapLvl = state.upgradeLevels.tap ?? 0;
  const energyLvl = state.upgradeLevels.energy ?? 0;
  const regenLvl = state.upgradeLevels.regen ?? 0;
  return {
    tapPower: BASE_TAP + tapLvl,
    maxEnergy: BASE_MAX_ENERGY + energyLvl * 10,
    energyRegen: 1 / Math.max(1, BASE_REGEN_SECONDS - regenLvl * REGEN_STEP_SECONDS),
  };
}

function passiveIncome(state: GameState): number {
  return BUILDINGS.reduce((sum, b) => {
    const level = state.buildingLevels[b.id] ?? 0;
    return sum + level * b.incomePerSec;
  }, 0);
}

function applyOfflineProgress(state: GameState): GameState {
  const now = Date.now();
  const elapsed = Math.max(0, (now - state.lastTickAt) / 1000);
  if (elapsed < 0.2) return { ...state, lastTickAt: now };

  const stats = deriveStats(state);
  const income = passiveIncome(state) * elapsed;
  const regen = Math.min(stats.maxEnergy, state.energy + stats.energyRegen * elapsed);
  const boostActive = state.boostEndsAt > now;
  const next: GameState = {
    ...state,
    ...stats,
    soft: state.soft + income,
    totalEarned: state.totalEarned + income,
    energy: regen,
    boostMultiplier: boostActive ? state.boostMultiplier : 1,
    boostEndsAt: boostActive ? state.boostEndsAt : 0,
    lastTickAt: now,
  };

  const progress = { ...next.taskProgress };
  progress.earn_50k = Math.min(50000, Math.floor(next.totalEarned));
  progress.taps_100 = Math.min(100, next.totalTaps);
  progress.taps_1000 = Math.min(1000, next.totalTaps);
  next.taskProgress = progress;
  return next;
}

export function useGameStore() {
  const [state, setState] = useState<GameState>(() => applyOfflineProgress(loadState()));
  const committedState = useRef(state);
  /** Bumped by resetProgress so the app can restart the session-only parts (kitchen, scene, tutorial). */
  const [resetId, setResetId] = useState(0);

  useLayoutEffect(() => {
    committedState.current = state;
  }, [state]);

  useEffect(() => {
    let savedState: GameState | null = null;
    const flushSave = () => {
      const snapshot = committedState.current;
      if (snapshot === savedState || isLocalSaveFrozen()) return;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
        savedState = snapshot;
      } catch {
        // Keep the snapshot pending and retry if storage becomes available again.
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushSave();
    };

    // A fixed interval cannot be postponed by continuous taps or the game tick.
    const id = window.setInterval(flushSave, 250);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', flushSave);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', flushSave);
      flushSave();
    };
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => {
      setState((prev) => {
        const now = Date.now();
        const dt = Math.min(2, (now - prev.lastTickAt) / 1000);
        if (dt <= 0) return prev;
        const stats = deriveStats(prev);
        const income = passiveIncome(prev) * dt;
        const boostActive = prev.boostEndsAt > now;
        return {
          ...prev,
          ...stats,
          soft: prev.soft + income,
          totalEarned: prev.totalEarned + income,
          energy: Math.min(stats.maxEnergy, prev.energy + stats.energyRegen * dt),
          boostMultiplier: boostActive ? prev.boostMultiplier : 1,
          boostEndsAt: boostActive ? prev.boostEndsAt : 0,
          lastTickAt: now,
          taskProgress: {
            ...prev.taskProgress,
            earn_50k: Math.min(50000, Math.floor(prev.totalEarned + income)),
          },
        };
      });
    }, 250);
    return () => window.clearInterval(id);
  }, []);

  const incomePerSec = useMemo(() => passiveIncome(state), [state]);

  const tap = useCallback((count = 1) => {
    let earned = 0;
    setState((prev) => {
      if (prev.energy < 1) return prev;
      const taps = Math.min(count, Math.floor(prev.energy));
      if (taps <= 0) return prev;
      const mult = prev.boostEndsAt > Date.now() ? prev.boostMultiplier : 1;
      earned = taps * prev.tapPower * mult;
      const totalTaps = prev.totalTaps + taps;
      return {
        ...prev,
        soft: prev.soft + earned,
        totalEarned: prev.totalEarned + earned,
        energy: prev.energy - taps,
        totalTaps,
        taskProgress: {
          ...prev.taskProgress,
          taps_100: Math.min(100, totalTaps),
          taps_1000: Math.min(1000, totalTaps),
          earn_50k: Math.min(50000, Math.floor(prev.totalEarned + earned)),
        },
      };
    });
    return earned;
  }, []);

  /** Start a dish: takes its energy; the caller checks there is enough. */
  const cookDish = useCallback((food: FoodDef) => {
    setState((prev) => {
      if (prev.energy < food.energy) return prev;
      return { ...prev, energy: prev.energy - food.energy };
    });
  }, []);

  /** A dish served to a customer: progress on the serve tasks (he pays once he has eaten). */
  const recordServe = useCallback(() => {
    setState((prev) => {
      const totalServed = prev.totalServed + 1;
      const taskProgress = { ...prev.taskProgress };
      for (const task of TASKS) {
        if (task.type === 'serve') taskProgress[task.id] = Math.min(task.target, totalServed);
      }
      return { ...prev, totalServed, taskProgress };
    });
  }, []);

  /** A customer paid for his meal. */
  const earnCoins = useCallback((amount: number) => {
    setState((prev) => ({ ...prev, soft: prev.soft + amount, totalEarned: prev.totalEarned + amount }));
  }, []);

  const buyUpgrade = useCallback((id: string) => {
    const def = UPGRADES.find((u) => u.id === id);
    if (!def) return false;
    let ok = false;
    setState((prev) => {
      const level = prev.upgradeLevels[id] ?? 0;
      if (level >= def.maxLevel) return prev;
      const cost = upgradeCost(def.baseCost, def.costFactor, level);
      if (prev.soft < cost) return prev;
      ok = true;
      const upgradeLevels = { ...prev.upgradeLevels, [id]: level + 1 };
      const next = { ...prev, soft: prev.soft - cost, upgradeLevels };
      const bought = Object.values(upgradeLevels).reduce((a, b) => a + b, 0);
      next.taskProgress = { ...next.taskProgress, upgrade_3: Math.min(3, bought) };
      return { ...next, ...deriveStats(next) };
    });
    return ok;
  }, []);

  const buyBuilding = useCallback((id: string) => {
    const def = BUILDINGS.find((b) => b.id === id);
    if (!def) return false;
    let ok = false;
    setState((prev) => {
      const level = prev.buildingLevels[id] ?? 0;
      const cost = upgradeCost(def.baseCost, def.costFactor, level);
      if (prev.soft < cost) return prev;
      ok = true;
      return {
        ...prev,
        soft: prev.soft - cost,
        buildingLevels: { ...prev.buildingLevels, [id]: level + 1 },
      };
    });
    return ok;
  }, []);

  const claimTask = useCallback((id: string) => {
    const def = TASKS.find((t) => t.id === id);
    if (!def) return false;
    let ok = false;
    setState((prev) => {
      if (prev.completedTasks.includes(id)) return prev;
      const progress = prev.taskProgress[id] ?? 0;
      if (progress < def.target) return prev;
      ok = true;
      return {
        ...prev,
        hard: prev.hard + def.reward,
        completedTasks: [...prev.completedTasks, id],
      };
    });
    return ok;
  }, []);

  const activateBoost = useCallback(
    (multiplier: number, durationSec: number, softCost: number, hardCost: number) => {
      let ok = false;
      setState((prev) => {
        if (prev.soft < softCost || prev.hard < hardCost) return prev;
        ok = true;
        const now = Date.now();
        const base = Math.max(now, prev.boostEndsAt);
        return {
          ...prev,
          soft: prev.soft - softCost,
          hard: prev.hard - hardCost,
          boostMultiplier: Math.max(prev.boostMultiplier, multiplier),
          boostEndsAt: base + durationSec * 1000,
        };
      });
      return ok;
    },
    [],
  );

  const buyShopPack = useCallback(
    (pack: {
      soft: number;
      hard: number;
      softPrice: number;
      hardPrice: number;
      refillEnergy: boolean;
    }) => {
      let ok = false;
      setState((prev) => {
        if (prev.soft < pack.softPrice || prev.hard < pack.hardPrice) return prev;
        ok = true;
        return {
          ...prev,
          soft: prev.soft - pack.softPrice + pack.soft,
          hard: prev.hard - pack.hardPrice + pack.hard,
          energy: pack.refillEnergy ? prev.maxEnergy : prev.energy,
          totalEarned: prev.totalEarned + pack.soft,
        };
      });
      return ok;
    },
    [],
  );

  /**
   * `total` — diamonds bought with Telegram Stars over all time, from the server. Adds only what is not credited yet;
   * a refund makes the total smaller and takes the diamonds back, but never below zero.
   */
  const syncPaidGems = useCallback((total: number) => {
    if (!Number.isSafeInteger(total) || total < 0) return;
    setState((prev) => {
      if (total === prev.paidGemsCredited) return prev;
      return { ...prev, hard: Math.max(0, prev.hard + total - prev.paidGemsCredited), paidGemsCredited: total };
    });
  }, []);

  const markInvite = useCallback(() => {
    setState((prev) => ({
      ...prev,
      taskProgress: { ...prev.taskProgress, invite_1: 1 },
    }));
  }, []);

  const resetProgress = useCallback(() => {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(TUTORIAL_STORAGE_KEY);
      localStorage.removeItem(KITCHEN_STORAGE_KEY);
    } catch {
      // Reset in memory even when storage is unavailable; saving will retry.
    }
    // Unspent bought diamonds survive the reset; the spent ones must not be credited again.
    setState((prev) => ({
      ...createInitialState(),
      hard: Math.min(prev.hard, prev.paidGemsCredited),
      paidGemsCredited: prev.paidGemsCredited,
    }));
    markCloudReset();
    setResetId((n) => n + 1);
  }, []);

  return {
    state,
    resetId,
    incomePerSec,
    tap,
    cookDish,
    recordServe,
    earnCoins,
    buyUpgrade,
    buyBuilding,
    claimTask,
    activateBoost,
    buyShopPack,
    syncPaidGems,
    markInvite,
    resetProgress,
  };
}

export type GameStore = ReturnType<typeof useGameStore>;
