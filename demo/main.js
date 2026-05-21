/**
 * lite-signal-gsap — Phase Chase demo
 *
 * A cluster of "follower" points each smooth-follows the cursor through
 * `tweenToSignal`, each with a different GSAP ease curve. Visualises how
 * different easings shape the lag, momentum, and overshoot of a reactive
 * smooth-follow watcher driven by the same retargeting source.
 *
 * What this demonstrates from the library surface:
 *   - tweenToSignal      (the killer feature: reactive-target retargeting)
 *   - Auto-cleanup       (followers are torn down inside an effect block
 *                         so changing duration/ease just disposes the
 *                         effect; no manual stop() calls needed)
 *   - stats()            (live HUD reading retargetCount + liveTweens)
 *
 * Zero-GC discipline in the render loop:
 *   - All follower colour strings and label text are precomputed at setup
 *     time and stored on the follower object. No template literals in the
 *     per-frame path.
 *   - HUD updates are change-gated: DOM textContent is only written when
 *     the underlying counter actually moves, which keeps steady-state
 *     fps/liveTweens frames allocation-free.
 *   - The pool-capacity suffix is cached once at HUD init.
 */

import {signal, effect} from "@zakkster/lite-signal";
import {tweenToSignal, stats} from "@zakkster/lite-signal-gsap";

// ─── Canvas setup ─────────────────────────────────────────────────────────

const canvas = document.getElementById("stage");
const ctx = canvas.getContext("2d");
let W = 0, H = 0, DPR = 1;

function resize() {
    DPR = window.devicePixelRatio || 1;
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = W * DPR;
    canvas.height = H * DPR;
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
}

window.addEventListener("resize", resize);
resize();

// ─── Reactive cursor state ────────────────────────────────────────────────

const cursorX = signal(W * 0.5);
const cursorY = signal(H * 0.5);

window.addEventListener("pointermove", (e) => {
    cursorX.set(e.clientX);
    cursorY.set(e.clientY);
});

// ─── Follower configuration ───────────────────────────────────────────────

const EASES = [
    {name: "linear", label: "linear"},
    {name: "power2.out", label: "power2.out"},
    {name: "power4.out", label: "power4.out"},
    {name: "back.out(1.7)", label: "back.out"},
    {name: "elastic.out(1,0.4)", label: "elastic.out"},
    {name: "bounce.out", label: "bounce.out"},
    {name: "expo.out", label: "expo.out"},
    {name: "circ.out", label: "circ.out"},
];

function hueFor(i, n) {
    return 30 + (i / n) * 26;
}   // 30–56°, amber band

let selectedEases = new Set(["power2.out", "back.out(1.7)", "elastic.out(1,0.4)", "bounce.out"]);
let duration = 0.4;

// followers[] is rebuilt whenever the user changes ease selection or duration.
// Each follower carries its own precomputed colour strings + label text so the
// render loop never allocates strings in steady state.
let followers = [];
let teardownFollowers = () => {
};

function buildFollower(ease, i, n) {
    const hue = hueFor(i, n);
    return {
        ease,
        x: signal(cursorX.peek()),
        y: signal(cursorY.peek()),
        // Precomputed strings — allocated ONCE per ease selection change.
        colorSoft: "hsla(" + hue + ", 95%, 55%, 0.18)",
        colorCore: "hsl(" + hue + ", 95%, 60%)",
        colorLabel: "hsla(" + hue + ", 95%, 70%, 0.85)",
        labelText: "  " + ease,
    };
}

function rebuildFollowers() {
    teardownFollowers();
    const eases = [...selectedEases];
    followers = eases.map((ease, i) => buildFollower(ease, i, eases.length));

    // Auto-cleanup pattern: declare the watchers inside an effect, and the
    // dispose closure tears down every tween in one call. No manual stop()
    // bookkeeping per follower — the bridge's onCleanup wiring handles it.
    teardownFollowers = effect(() => {
        for (const f of followers) {
            tweenToSignal(f.x, cursorX, {duration, ease: f.ease});
            tweenToSignal(f.y, cursorY, {duration, ease: f.ease});
        }
    });
}

// ─── UI bindings ──────────────────────────────────────────────────────────

const easeGrid = document.getElementById("easeGrid");
EASES.forEach((e) => {
    const btn = document.createElement("button");
    btn.textContent = e.label;
    btn.dataset.ease = e.name;
    if (selectedEases.has(e.name)) btn.classList.add("active");
    btn.addEventListener("click", () => {
        if (selectedEases.has(e.name)) {
            if (selectedEases.size === 1) return; // keep at least one
            selectedEases.delete(e.name);
            btn.classList.remove("active");
        } else {
            selectedEases.add(e.name);
            btn.classList.add("active");
        }
        rebuildFollowers();
    });
    easeGrid.appendChild(btn);
});

const durInput = document.getElementById("dur");
const durOut = document.getElementById("durOut");
durInput.addEventListener("input", () => {
    duration = parseFloat(durInput.value);
    durOut.textContent = duration.toFixed(2) + "s";
    rebuildFollowers();
});

rebuildFollowers();

// ─── Render loop ──────────────────────────────────────────────────────────

const fpsEl = document.getElementById("fps");
const liveTweensEl = document.getElementById("liveTweens");
const poolEl = document.getElementById("pool");
const retargetsEl = document.getElementById("retargets");
const rpsEl = document.getElementById("rps");
const hwmEl = document.getElementById("hwm");

// Constants captured once.
const TWO_PI = Math.PI * 2;
const GRID_BG = "#0b0c0e";
const GRID_LINE = "#14161a";
const CARRIER_FG = "#ffb000";
const FONT_LABEL = "10px ui-monospace, monospace";

// Pool capacity is fixed after first tween — cache the trailing portion once.
let poolSuffix = "";  // initialised on first stats() read below

// HUD change-detection: only touch the DOM when the displayed value moves.
let lastFps = -1, lastLiveTweens = -1, lastPool = -1;
let lastRetargets = -1, lastRps = -1, lastHwm = -1;

let lastTime = performance.now();
let frameAcc = 0, frames = 0, fps = 0;
let lastRetargetSample = 0;
let lastSampleTime = lastTime;
let retargetRate = 0;

function drawGrid() {
    ctx.fillStyle = GRID_BG;
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = GRID_LINE;
    ctx.lineWidth = 1;
    const step = 40;
    ctx.beginPath();
    for (let x = (W % step) / 2; x < W; x += step) {
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, H);
    }
    for (let y = (H % step) / 2; y < H; y += step) {
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(W, y + 0.5);
    }
    ctx.stroke();
}

function drawCarrier(cx, cy) {
    ctx.strokeStyle = CARRIER_FG;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 14, cy + 0.5);
    ctx.lineTo(cx - 4, cy + 0.5);
    ctx.moveTo(cx + 4, cy + 0.5);
    ctx.lineTo(cx + 14, cy + 0.5);
    ctx.moveTo(cx + 0.5, cy - 14);
    ctx.lineTo(cx + 0.5, cy - 4);
    ctx.moveTo(cx + 0.5, cy + 4);
    ctx.lineTo(cx + 0.5, cy + 14);
    ctx.stroke();

    ctx.fillStyle = CARRIER_FG;
    ctx.beginPath();
    ctx.arc(cx, cy, 1.5, 0, TWO_PI);
    ctx.fill();
}

function drawFollower(f, cx, cy) {
    const fx = f.x.peek();
    const fy = f.y.peek();

    // Trail from target to follower — shows lag amount visually.
    const dx = cx - fx, dy = cy - fy;
    if ((dx * dx + dy * dy) > 16) {  // skip sqrt; threshold of 4 → 16 squared
        ctx.strokeStyle = f.colorSoft;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(fx, fy);
        ctx.lineTo(cx, cy);
        ctx.stroke();
    }

    // Follower halo + core.
    ctx.fillStyle = f.colorSoft;
    ctx.beginPath();
    ctx.arc(fx, fy, 16, 0, TWO_PI);
    ctx.fill();

    ctx.fillStyle = f.colorCore;
    ctx.beginPath();
    ctx.arc(fx, fy, 5, 0, TWO_PI);
    ctx.fill();

    // Label.
    ctx.fillStyle = f.colorLabel;
    ctx.fillText(f.labelText, fx + 8, fy);
}

// One-time HUD init: stamp the static font + cache the pool suffix.
{
    const s0 = stats();
    poolSuffix = " / " + s0.proxyPoolCapacity;
    ctx.font = FONT_LABEL;
    ctx.textBaseline = "middle";
}

function tick(now) {
    const dt = now - lastTime;
    lastTime = now;
    frameAcc += dt;
    frames++;
    if (frameAcc >= 500) {
        fps = Math.round((frames * 1000) / frameAcc);
        frameAcc = 0;
        frames = 0;
    }

    if (now - lastSampleTime >= 500) {
        const sNow = stats();
        retargetRate = Math.round(((sNow.retargetCount - lastRetargetSample) * 1000) / (now - lastSampleTime));
        lastRetargetSample = sNow.retargetCount;
        lastSampleTime = now;
    }

    drawGrid();
    const cx = cursorX.peek();
    const cy = cursorY.peek();
    // Font is sticky on the canvas state — no need to re-set per frame.
    for (let i = 0; i < followers.length; i++) {
        drawFollower(followers[i], cx, cy);
    }
    drawCarrier(cx, cy);

    // HUD — guarded writes only. textContent assignment otherwise allocates
    // a fresh string from the number coercion every frame, even when the
    // displayed value hasn't moved.
    const s = stats();
    if (fps !== lastFps) {
        fpsEl.textContent = fps;
        lastFps = fps;
    }
    if (s.liveTweens !== lastLiveTweens) {
        liveTweensEl.textContent = s.liveTweens;
        lastLiveTweens = s.liveTweens;
    }
    if (s.pooledProxies !== lastPool) {
        poolEl.textContent = s.pooledProxies + poolSuffix;
        lastPool = s.pooledProxies;
    }
    if (s.retargetCount !== lastRetargets) {
        retargetsEl.textContent = s.retargetCount;
        lastRetargets = s.retargetCount;
    }
    if (retargetRate !== lastRps) {
        rpsEl.textContent = retargetRate;
        lastRps = retargetRate;
    }
    if (s.poolHighWaterMark !== lastHwm) {
        hwmEl.textContent = s.poolHighWaterMark;
        lastHwm = s.poolHighWaterMark;
    }

    requestAnimationFrame(tick);
}

requestAnimationFrame(tick);