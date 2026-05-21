/**
 * @zakkster/lite-signal-gsap
 * -------------------------
 * Zero-GC bridge between GSAP and @zakkster/lite-signal.
 *
 * Peer dependencies:
 *   - `gsap`                  ^3.0.0
 *   - `@zakkster/lite-signal`  ^1.1.0
 *
 * Allocation profile
 * ──────────────────
 *  Per tween construction: one proxy slot claimed from a preallocated pool,
 *    one callable handle returned. The GSAP tween itself allocates internally;
 *    that is outside the bridge's control.
 *  Per frame in steady state: zero allocations from this library. GSAP's
 *    ticker calls a memoised onUpdate that performs a single `signal.set`
 *    (scalar) or a key-loop of `signal.set` calls (record).
 *  Per retarget (`tweenToSignal` only): one new GSAP tween via overwrite;
 *    the proxy slot, `onUpdate` handler, and onUpdateParams array are all
 *    reused. The bridge itself adds no allocations on retarget.
 *
 * Auto-cleanup
 * ────────────
 *  Every tween constructor calls `onCleanup(stop)` unconditionally. If
 *  called outside a tracking context, `onCleanup` is a silent no-op; if
 *  called inside an `effect` / `computed` / `watch` body, the tween is
 *  killed automatically when the observer re-runs or disposes.
 */

import type { Signal } from "@zakkster/lite-signal";
import type { gsap } from "gsap";

// ─── Public type aliases ──────────────────────────────────────────────────

/** A lite-signal whose value is a number. */
export type NumericSignal = Signal<number>;

/**
 * A plain object whose values are numeric signals. Each field is animated
 * independently — `tweenRecordSignal` calls `.set()` on each signal per
 * frame, so downstream observers get per-field reactivity (no whole-object
 * replacement).
 *
 *     const t = { x: signal(0), y: signal(0), scale: signal(1) };
 *     tweenRecordSignal(t, { x: 100, scale: 1.5 }, { duration: 1 });
 */
export type SignalRecord<T extends Record<string, number> = Record<string, number>> = {
    readonly [K in keyof T]: Signal<T[K]>;
};

/**
 * GSAP TweenVars restricted to fields meaningful for the bridge.
 *
 * Property-name fields (e.g. `x: 100`) are excluded — target values are
 * always supplied through dedicated `target` / `targets` parameters.
 */
export type SignalTweenVars = Pick<
    gsap.TweenVars,
    | "duration"
    | "ease"
    | "delay"
    | "repeat"
    | "yoyo"
    | "repeatDelay"
    | "paused"
    | "immediateRender"
    | "overwrite"
    | "id"
    | "onStart"
    | "onUpdate"
    | "onComplete"
    | "onReverseComplete"
    | "onRepeat"
    | "callbackScope"
>;

/**
 * Variant of `SignalTweenVars` used by `tweenToSignal`.
 *
 * `onComplete` and `onInterrupt` are deliberately omitted: in a reactive-
 * target watcher they fire per-retarget rather than per-watcher lifetime,
 * which produces surprising semantics. Use `onSettle` instead — it fires
 * each time the follower catches the target and no retarget is pending.
 * The returned `stop` handle is the end-of-life signal.
 */
export type SignalToVars = Pick<
    gsap.TweenVars,
    | "duration"
    | "ease"
    | "delay"
    | "paused"
    | "immediateRender"
    | "id"
    | "onStart"
    | "onUpdate"
    | "onRepeat"
    | "callbackScope"
> & {
    /**
     * Fires when the live tween reaches its target without being interrupted
     * by a retarget. May fire multiple times over a watcher's lifetime if
     * the target stays still long enough between retargets.
     */
    onSettle?: gsap.Callback;
};

/**
 * Handle returned by every tween constructor.
 *
 * Calling the handle kills the underlying GSAP tween and releases the
 * proxy slot back to the pool. Idempotent and re-entrancy-safe.
 *
 * The `tween` property points to the live GSAP tween (for `tweenToSignal`,
 * it is reassigned on every retarget — always references the currently
 * running tween). Use it for pause / reverse / timeScale / progress.
 */
export interface TweenHandle {
    (): void;
    /** Live reference to the underlying GSAP tween. Reassigned on retarget. */
    tween: gsap.core.Tween;
}

// ─── Scalar tween ─────────────────────────────────────────────────────────

/**
 * Tween a numeric signal toward a target value.
 *
 * @example
 *   const opacity = signal(0);
 *   tweenSignal(opacity, 1, { duration: 0.5, ease: "power2.out" });
 *
 * @example  // Manual lifetime
 *   const stop = tweenSignal(playerX, 500, { duration: 2 });
 *   if (cancelled) stop();
 *
 * @example  // Inside an effect — auto-killed when the effect re-runs or disposes
 *   effect(() => {
 *       if (alarm()) tweenSignal(opacity, 1, { duration: 0.5 });
 *   });
 */
export function tweenSignal(
    targetSignal: NumericSignal,
    targetValue: number,
    vars?: SignalTweenVars
): TweenHandle;

// ─── Reactive-target tween ────────────────────────────────────────────────

/**
 * Tween a signal toward a value derived from another reactive source.
 *
 * Whenever any signal read by `targetSignal` changes, the live tween is
 * retargeted (a new GSAP tween is started with `overwrite: "auto"` against
 * the SAME proxy slot — no per-retarget allocation from the bridge).
 *
 * Use case: smooth-follow a moving target (cursor, physics body, networked
 * value, computed reactive value) with momentum-like easing.
 *
 * Lifecycle hooks: only `onSettle` is exposed. The per-tween `onComplete`
 * and `onInterrupt` are stripped, since in a retargeting watcher they fire
 * per overwrite and create surprising semantics. The returned `stop`
 * handle is the end-of-life signal.
 *
 * ⚠️ Do NOT pass a `targetSignal` that transitively reads `outputSignal`.
 * That creates an infinite reactive loop: every frame, the GSAP tick
 * mutates `outputSignal`, which re-fires the watcher, which restarts the
 * tween. The target must be an independent driver.
 *
 * @example  // Smooth-follow cursor with quarter-second lag
 *   tweenToSignal(playerX, cursorX, {
 *       duration: 0.25,
 *       ease: "power2.out"
 *   });
 *
 * @example  // Reactive-target with arbitrary projection
 *   const target = computed(() => cursorX() + Math.sin(time() * 0.01) * 50);
 *   tweenToSignal(playerX, target, { duration: 0.3 });
 */
export function tweenToSignal(
    outputSignal: NumericSignal,
    targetSignal: NumericSignal | (() => number),
    vars?: SignalToVars
): TweenHandle;

// ─── Multi-property tween ─────────────────────────────────────────────────

/**
 * Tween multiple numeric signals as one GSAP tween — single ticker
 * subscription, single onUpdate, one `.set()` call per field per frame.
 *
 * The first argument is a plain object whose values are signals
 * (`{ x: signal(0), y: signal(0) }`), NOT a signal whose value is an
 * object. Each field signal propagates independently downstream.
 *
 * Only keys present in `targets` are animated. Other fields in the
 * record are left untouched.
 *
 * @example
 *   const t = { x: signal(0), y: signal(0), scale: signal(1) };
 *   tweenRecordSignal(t, { x: 100, scale: 1.5 }, { duration: 1 });
 *   //                          ^ y is left at 0; x and scale animate
 *
 * Proxy shape constraint: the bridge reuses a pooled proxy across claims.
 * If you mix wildly different record shapes (`{x,y}` then `{r,g,b,a}`
 * then `{u,v}` on the same pool), the proxy accumulates keys and V8
 * polymorphises its hidden class — a measurable hot-path penalty for
 * extreme workloads (120fps WebGL). For typical UI animation this is
 * irrelevant. See README → Proxy Monomorphism for the full guidance.
 */
export function tweenRecordSignal<T extends Record<string, number>>(
    signalRecord: SignalRecord<T>,
    targets: Partial<T>,
    vars?: SignalTweenVars
): TweenHandle;

// ─── Lifecycle / global controls ──────────────────────────────────────────

/**
 * Kill every live tween targeting `target`. The target may be either a
 * scalar signal (matches tweens created via `tweenSignal` or
 * `tweenToSignal`) or a record (matches tweens created via
 * `tweenRecordSignal`).
 *
 * If `target` is omitted, kills every tween managed by the bridge.
 *
 * Existing handles remain callable (idempotent no-ops after kill).
 */
export function killTweensOf(
    target?: NumericSignal | SignalRecord<Record<string, number>>
): void;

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
 * semantic; for a strict "actively rendering right now" check, use the
 * handle's `.tween.isActive()` directly.
 */
export function isTweening(
    target: NumericSignal | SignalRecord<Record<string, number>>
): boolean;

/**
 * Configure pool sizes and bridge-wide defaults. MUST be called before the
 * first tween is created; later calls throw.
 *
 * @throws Error("lite-signal-gsap configuration is locked after first use")
 *
 * Defaults: `proxyPoolSize: 64`, `growthPolicy: "throw"`, `defaults: {}`.
 */
export function configure(opts: {
    /** Initial size of the internal proxy-object pool. */
    proxyPoolSize?: number;
    /** What to do when the proxy pool is exhausted. Mirrors lite-signal semantics. */
    growthPolicy?: "throw" | "grow";
    /** Default tween vars merged into every call (call-site vars take precedence). */
    defaults?: SignalTweenVars;
}): void;

/** Snapshot of bridge counters. Useful for diagnostics, tests, and HUDs. */
export interface BridgeStats {
    /** Tweens currently running (not yet completed or killed). */
    readonly liveTweens: number;
    /** Proxy slots currently available in the pool. */
    readonly pooledProxies: number;
    /** Configured pool capacity (throw-policy ceiling, grow-policy initial). */
    readonly proxyPoolCapacity: number;
    /** Lifetime peak of allocated proxy slots. */
    readonly poolHighWaterMark: number;
    /** Lifetime count of `tweenToSignal` retargets, for follow-performance profiling. */
    readonly retargetCount: number;
}

export function stats(): BridgeStats;
