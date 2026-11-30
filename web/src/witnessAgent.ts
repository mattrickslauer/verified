// The realtime witness (docs/ARCHITECTURE.md v3.4): every few seconds while recording, if pacing allows, draft
// the one request that would convince a skeptic most (on-device first), refine it in the cloud with the latest
// frames when online (4 s budget), record it in the chain, then say it aloud and show it; in the background, a
// local Notification. It never verifies anything and recording never waits for it.

import { intentionForPrompt, witnessDraft, witnessRefine, type WitnessAsk } from "./ai";
import { configured, FIXTURES } from "./firebase";
import type { Session } from "./recorder";
import { speak, stopSpeaking } from "./voice";
import { askedText, canAsk, sessionText, validRid, worthAsking } from "./witness";
import { unmetRequirements } from "./v4";

const REFINE_BUDGET_MS = 4000;
const QUIET_BACKOFF_MS = 20_000;
const ERROR_BACKOFF_MS = 30_000;
function budget<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const t = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error("witness refine over budget")), ms)));
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export class WitnessAgent {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private stopped = false;
  /** Earliest next model call: after a quiet draft or a failure the witness backs off instead of re-asking the model every tick. */
  private nextTryAt = 0;
  private capturing = false;
  voice = true;
  /** Last reason the witness stayed quiet, for the record screen. */
  status: "idle" | "thinking" | "unavailable" = "idle";
  onStatus: (s: WitnessAgent["status"]) => void = () => {};

  constructor(private session: Session) {}

  /** Sample-data builds have no model; `?witness=demo` plays scripted asks so the UI and chain events can be seen. */
  readonly demo = FIXTURES && typeof location !== "undefined" && new URLSearchParams(location.search).get("witness") === "demo";
  get available() {
    return configured || this.demo;
  }

  start() {
    if (!this.available || this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.demo ? 1000 : 5000);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A clip is recording or a shot is being saved/checked: no new asks, and whatever is being said stops. */
  setCapturing(on: boolean) {
    this.capturing = on;
    if (on) stopSpeaking();
  }

  private set(s: WitnessAgent["status"]) {
    this.status = s;
    this.onStatus(s);
  }

  async tick() {
    const s = this.session;
    if (this.capturing) return;
    if (this.demo) return this.demoTick();
    if (this.busy || this.stopped || Date.now() < this.nextTryAt || !canAsk(Date.now(), s.startedAt, s.witness)) return;
    this.busy = true;
    this.set("thinking");
    try {
      const intention = intentionForPrompt(s.intentionObj);
      const session = sessionText({ elapsedMs: Date.now() - s.startedAt, distanceM: s.state.distanceM, labels: s.labels, gpsCount: s.gpsCount, motionOn: s.state.motionOn });
      const asked = askedText(s.witness);
      // v4.10: the plan and what isn't captured yet, so the witness asks for unmet requirements first.
      const pv = { plan: JSON.stringify(s.plan), unmet: JSON.stringify(unmetRequirements(s.plan, s.state.facts)) };
      let a: WitnessAsk & { mode: "on_device" | "cloud" } = await witnessDraft(intention, session, asked, pv);
      if (navigator.onLine) {
        const frames = s.framesForJudge().slice(-3);
        try {
          // Contract v3.4: a 4 s budget for the cloud refinement, then the on-device draft stands.
          const r = await budget(witnessRefine(intention, session, asked, a, frames, s.startedAt, pv), REFINE_BUDGET_MS);
          if (r.ask.trim()) a = { ...r, mode: "cloud" };
        } catch {
          /* 4 s budget or offline: keep the on-device draft */
        }
      }
      // A capture may have started while the models were thinking: drop the ask before it is chained or spoken.
      if (this.stopped || this.capturing || !worthAsking(a) || !canAsk(Date.now(), s.startedAt, s.witness)) {
        this.nextTryAt = Date.now() + QUIET_BACKOFF_MS; // nothing to ask now: look again a little later
        return this.set("idle");
      }
      const req = s.witnessAsk(a.ask, a.kind, a.why, a.mode, validRid(a.requirementId, s.plan));
      this.deliver(req.ask, req.wid);
      this.set("idle");
    } catch (e) {
      console.warn("witness unavailable", e);
      this.nextTryAt = Date.now() + ERROR_BACKOFF_MS; // e.g. offline with no on-device model: don't retry every tick
      this.set("unavailable");
    } finally {
      this.busy = false;
    }
  }

  private demoTick() {
    const s = this.session;
    const DEMO = [
      { ask: "Show me the water you're fishing", kind: "show" as const, why: "the place matches the claim" },
      { ask: "What lure are you using?", kind: "tell" as const, why: "detail a stager wouldn't plan" },
    ];
    const n = s.witness.requests.length;
    const last = s.witness.requests[n - 1];
    if (n >= DEMO.length || s.state.witnessOpen || Date.now() - s.startedAt < 3000 || (last && Date.now() - (last.closedAt ?? last.at) < 3000)) return;
    // Unmet plan requirements first (v4.10), like the real prompts are told to.
    const target = unmetRequirements(s.plan, s.state.facts).find(
      (r) => (r.evidence === "witness" || r.evidence === "frames") && !s.witness.requests.some((q) => q.rid === r.id),
    );
    const req = target
      ? s.witnessAsk(target.ask.slice(0, 100), target.evidence === "frames" ? "show" : "do", "an item of the plan not captured yet", "on_device", target.id)
      : s.witnessAsk(DEMO[n].ask, DEMO[n].kind, DEMO[n].why, "on_device");
    this.deliver(req.ask, req.wid);
  }

  private deliver(ask: string, wid: string) {
    if (this.voice) void speak(ask);
    if (typeof document !== "undefined" && document.hidden && "Notification" in window && Notification.permission === "granted") {
      try {
        const n = new Notification("Your witness asks", { body: ask, tag: wid, requireInteraction: true });
        n.onclick = () => {
          window.focus();
          n.close();
        };
      } catch (e) {
        console.warn("notification failed", e); // e.g. Android Chrome needs a service worker; the toast still shows
      }
    }
  }
}
