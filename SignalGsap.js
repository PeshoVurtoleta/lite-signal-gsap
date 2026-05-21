/**
 * @zakkster/lite-signal-gsap
 * -------------------------
 * Zero-GC bridge between GSAP and @zakkster/lite-signal.
 *
 * Architecture: preallocated proxy pool + module-level onUpdate handler +
 * generation-guarded sentinel against overwrite races.
 *
 * Performance characteristics:
 *   - Per tween construction: 1 proxy slot claimed, 1 callable handle
 *     returned, GSAP allocates its own tween internally.
 *   - Per frame in steady state: zero allocations from this library.
 *   - Per retarget (tweenToSignal only): 1 new GSAP tween via overwrite.
 *     The proxy slot, onUpdate handler, and 2-slot onUpdateParams array
 *     are reused — the bridge itself contributes zero allocations.
 *
 * Auto-cleanup: every tween constructor calls `onCleanup(stop)`
 * unconditionally. lite-signal's onCleanup is a no-op outside a tracking
 * context, so calling it always is safe; inside an effect/computed/watch,
 * the tween is killed when the observer re-runs or disposes.
 */

import { effect, onCleanup } from "@zakkster/lite-signal";
import gsap from "gsap";

// ─── Internal State & Pools ──────────────────────────────────────────────────

let configLocked = false;
let maxCapacity = 64;
let growthPolicy = "throw";
let globalDefaults = {};

const proxyPool = [];
const activeProxies = new Set();
let poolHighWaterMark = 0;
let retargetCount = 0;

// ─── Configuration & Stats ───────────────────────────────────────────────────

/**
 * Configure pool sizes and bridge-wide defaults. MUST be called before
 * the first tween is created; later calls throw.
 *
 * @param {object} [opts]
 * @param {number}         [opts.proxyPoolSize=64]
 * @param {"throw"|"grow"} [opts.growthPolicy="throw"]
 * @param {object}         [opts.defaults={}]
 */
export function configure(opts = {}) {
    if (configLocked) throw new Error("lite-signal-gsap configuration is locked after first use");
    if (opts.proxyPoolSize !== undefined) maxCapacity = opts.proxyPoolSize;
    if (opts.growthPolicy !== undefined) growthPolicy = opts.growthPolicy;
    if (opts.defaults !== undefined) globalDefaults = opts.defaults;
}

/** Snapshot of bridge counters. */
export function stats() {
    return {
        liveTweens: activeProxies.size,
        pooledProxies: proxyPool.length,
        proxyPoolCapacity: maxCapacity,
        poolHighWaterMark,
        retargetCount
    };
}

// ─── Zero-GC Hot Paths ───────────────────────────────────────────────────────

/**
 * Module-level onUpdate for scalar tweens. Generation guard rejects stale
 * fires from overwritten tweens before they can write to a recycled slot.
 * @private
 */
function sharedOnUpdate(proxy, expectedGen) {
    if (proxy.gen !== expectedGen) return;
    proxy._sig.set(proxy.value);
}

/**
 * Module-level onUpdate for record tweens. The `for...in` loop allocates
 * nothing in V8 hot paths: it iterates own enumerable string keys without
 * an iterator object.
 * @private
 */
function sharedRecordOnUpdate(proxy, expectedGen) {
    if (proxy.gen !== expectedGen) return;
    for (const key in proxy._sigs) {
        proxy._sigs[key].set(proxy[key]);
    }
}

// ─── Proxy Management ────────────────────────────────────────────────────────

/**
 * Claim a proxy slot from the pool. Bumps generation and preallocates the
 * 2-slot onUpdateParams array if this is a fresh slot.
 * @private
 */
function claimProxy() {
    configLocked = true;
    let proxy;

    if (proxyPool.length > 0) {
        proxy = proxyPool.pop();
    } else {
        if (poolHighWaterMark >= maxCapacity && growthPolicy === "throw") {
            throw new Error(`lite-signal-gsap proxy pool exhausted (${maxCapacity}). Use configure({ growthPolicy: 'grow' })`);
        }
        poolHighWaterMark++;
        proxy = { gen: 0, params: [] };
        proxy.params[0] = proxy;
        proxy.params[1] = 0;
    }

    proxy.gen++;
    proxy.params[1] = proxy.gen;
    activeProxies.add(proxy);

    return proxy;
}

/**
 * Return a proxy to the pool. Nullifies reactive links and resets record
 * keys to 0 so the slot is in a known state on next claim. Old keys are
 * NOT deleted — see README → Proxy Monomorphism.
 * @private
 */
function releaseProxy(proxy) {
    activeProxies.delete(proxy);
    proxy._sig = null;

    if (proxy._sigs) {
        for (const key in proxy._sigs) proxy[key] = 0;
        proxy._sigs = null;
    }

    proxyPool.push(proxy);
}

// ─── Core API ────────────────────────────────────────────────────────────────

/**
 * Tween a numeric signal toward a target value.
 *
 * @param {Signal<number>} targetSignal
 * @param {number}         targetValue
 * @param {object}         [vars]
 * @returns {(() => void) & { tween: gsap.core.Tween }}
 */
export function tweenSignal(targetSignal, targetValue, vars = {}) {
    const proxy = claimProxy();
    proxy.value = targetSignal.peek();
    proxy._sig = targetSignal;

    let isKilled = false;
    let userOnComplete = vars.onComplete;
    let userOnInterrupt = vars.onInterrupt;

    const stop = () => {
        if (isKilled) return;
        isKilled = true;
        userOnComplete = null;
        userOnInterrupt = null;
        if (stop.tween) stop.tween.kill();
        releaseProxy(proxy);
    };

    const mergedVars = {
        ...globalDefaults,
        ...vars,
        value: targetValue,
        onUpdate: sharedOnUpdate,
        onUpdateParams: proxy.params,
        onComplete: function () {
            // Capture into a local BEFORE stop() nullifies the outer reference.
            // stop() clears userOnComplete to break the closure-leak chain for
            // long-lived references; reading it after stop() would yield null.
            const cb = userOnComplete;
            stop();
            if (cb) cb.call(this);
        },
        onInterrupt: function () {
            const cb = userOnInterrupt;
            stop();
            if (cb) cb.call(this);
        }
    };

    stop.tween = gsap.to(proxy, mergedVars);
    onCleanup(stop);

    return stop;
}

/**
 * Tween multiple numeric signals (a `Record<string, Signal<number>>`) as
 * a single GSAP tween — one ticker subscription, one onUpdate, N
 * `signal.set` calls per frame.
 *
 * @param {Record<string, Signal<number>>} signalRecord
 * @param {Record<string, number>}         targetRecord
 * @param {object}                         [vars]
 * @returns {(() => void) & { tween: gsap.core.Tween }}
 */
export function tweenRecordSignal(signalRecord, targetRecord, vars = {}) {
    const proxy = claimProxy();
    proxy._sigs = signalRecord;

    for (const key in signalRecord) {
        proxy[key] = signalRecord[key].peek();
    }

    let isKilled = false;
    let userOnComplete = vars.onComplete;
    let userOnInterrupt = vars.onInterrupt;

    const stop = () => {
        if (isKilled) return;
        isKilled = true;
        userOnComplete = null;
        userOnInterrupt = null;
        if (stop.tween) stop.tween.kill();
        releaseProxy(proxy);
    };

    const mergedVars = {
        ...globalDefaults,
        ...vars,
        ...targetRecord,
        onUpdate: sharedRecordOnUpdate,
        onUpdateParams: proxy.params,
        onComplete: function () {
            const cb = userOnComplete;
            stop();
            if (cb) cb.call(this);
        },
        onInterrupt: function () {
            const cb = userOnInterrupt;
            stop();
            if (cb) cb.call(this);
        }
    };

    stop.tween = gsap.to(proxy, mergedVars);
    onCleanup(stop);

    return stop;
}

/**
 * Tween a signal toward a value derived from another reactive source.
 * The live tween retargets via GSAP overwrite whenever any signal read
 * by `targetSignal` changes.
 *
 * `onComplete` and `onInterrupt` are deliberately stripped from `vars`
 * because in a retargeting watcher they would fire per-overwrite, which
 * produces surprising semantics. Use `onSettle` instead — fires only
 * when the live tween completes without being interrupted by a retarget.
 *
 * @param {Signal<number>}                outputSignal
 * @param {Signal<number>|(() => number)} targetSignal
 * @param {object}                        [vars]
 * @param {Function}                      [vars.onSettle]
 * @returns {(() => void) & { tween: gsap.core.Tween }}
 */
export function tweenToSignal(outputSignal, targetSignal, vars = {}) {
    const proxy = claimProxy();
    proxy.value = outputSignal.peek();
    proxy._sig = outputSignal;

    let isKilled = false;
    const { onComplete, onInterrupt, onSettle, ...gsapVars } = vars;

    // No-op initialiser so `stop()` can be called inside a synchronous
    // first-run completion (e.g. duration: 0 + immediateRender: true) before
    // the effect call returns the real disposer.
    let stopEffect = () => {};

    const stop = () => {
        if (isKilled) return;
        isKilled = true;
        stopEffect();
        if (stop.tween) stop.tween.kill();
        releaseProxy(proxy);
    };

    // Hoist the onComplete closure to once-per-watcher. The same reference
    // is reused for every retarget tween, eliminating per-retarget closure
    // allocation. Captures `onSettle` from the destructure above.
    const hoistedOnComplete = onSettle
        ? function () { onSettle.call(this); }
        : undefined;

    // Pre-allocate the vars object passed to every gsap.to() call. Mutated
    // in-place per retarget; GSAP reads its fields at tween-creation time
    // and does not retain the reference after the tween starts, so reusing
    // it is safe. Eliminates the per-retarget object-literal allocation.
    const retargetVars = {
        ...globalDefaults,
        ...gsapVars,
        overwrite: "auto",
        onUpdate: sharedOnUpdate,
        onUpdateParams: proxy.params,
        onComplete: hoistedOnComplete,
        value: 0  // placeholder; mutated per retarget below
    };

    // The effect's initial run is target acquisition, not a retarget — guard
    // the counter so external observers see the correct retarget count.
    let isFirstRun = true;

    stopEffect = effect(() => {
        const nextValue = targetSignal();

        if (!isFirstRun) retargetCount++;
        isFirstRun = false;

        proxy.gen++;
        proxy.params[1] = proxy.gen;
        retargetVars.value = nextValue;

        stop.tween = gsap.to(proxy, retargetVars);
    });

    onCleanup(stop);

    return stop;
}

/**
 * Kill every live tween targeting `target`. Accepts either a scalar signal
 * (matches `tweenSignal` / `tweenToSignal` proxies) or a record object
 * (matches `tweenRecordSignal` proxies). If omitted, kills everything
 * managed by the bridge.
 *
 * @param {Signal<unknown>|Record<string, Signal<number>>} [target]
 */
export function killTweensOf(target) {
    // Snapshot before killing — gsap.killTweensOf triggers onInterrupt which
    // calls our cleanup which mutates activeProxies. Iterating + mutating a
    // Set concurrently is technically defined but fragile; snapshot is clearer.
    const toKill = [];
    if (target) {
        for (const proxy of activeProxies) {
            if (proxy._sig === target || proxy._sigs === target) {
                toKill.push(proxy);
            }
        }
    } else {
        for (const proxy of activeProxies) toKill.push(proxy);
    }
    for (let i = 0; i < toKill.length; i++) {
        gsap.killTweensOf(toKill[i]);
    }
}

/**
 * Returns `true` if the bridge owns a live tween for `target`.
 *
 * Synchronously accurate from the moment of creation — does NOT wait for
 * GSAP's first tick. Membership reflects the bridge's proxy lifecycle:
 * a tween enters on creation and leaves on natural completion,
 * interruption, explicit kill, or `killTweensOf`.
 *
 * Note: this differs subtly from `gsap.isTweening`, which is tick-gated
 * and additionally returns false for paused or delayed tweens. For a
 * lifecycle-aware bridge check, Set membership is the more useful
 * semantic; for a strict "is this tween actively rendering right now"
 * check, use the handle's `.tween.isActive()` directly.
 *
 * @param {Signal<unknown>|Record<string, Signal<number>>} target
 * @returns {boolean}
 */
export function isTweening(target) {
    if (!target) return false;
    for (const proxy of activeProxies) {
        if (proxy._sig === target || proxy._sigs === target) {
            return true;
        }
    }
    return false;
}
