import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "./recorder";

const { draft, speak, stopSpeaking } = vi.hoisted(() => ({ draft: vi.fn(), speak: vi.fn(), stopSpeaking: vi.fn() }));
vi.mock("./ai", () => ({ intentionForPrompt: () => "{}", witnessDraft: draft, witnessRefine: () => Promise.reject(new Error("offline")) }));
vi.mock("./firebase", () => ({ configured: true, FIXTURES: false }));
vi.mock("./voice", () => ({ speak, stopSpeaking }));

import { WitnessAgent } from "./witnessAgent";

const ASK = { ask: "Show the ruler", kind: "show", why: "", gain: 0.5, mode: "on_device" };

function setup() {
  const witnessAsk = vi.fn((ask: string) => ({ ask, wid: "w1" }));
  const session = {
    startedAt: Date.now() - 60_000,
    witness: { requests: [] },
    intentionObj: {},
    state: { distanceM: 0, motionOn: false, facts: {} },
    labels: [],
    gpsCount: 0,
    plan: null,
    framesForJudge: () => [],
    witnessAsk,
  } as unknown as Session;
  return { agent: new WitnessAgent(session), witnessAsk };
}

describe("the witness stays quiet while evidence is captured", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    draft.mockResolvedValue(ASK);
  });

  it("asks aloud when nothing is being captured", async () => {
    const { agent, witnessAsk } = setup();
    await agent.tick();
    expect(witnessAsk).toHaveBeenCalledOnce();
    expect(speak).toHaveBeenCalledWith("Show the ruler");
  });

  it("doesn't draft or ask during a capture, and asks again once it ends", async () => {
    const { agent, witnessAsk } = setup();
    agent.setCapturing(true);
    await agent.tick();
    expect(draft).not.toHaveBeenCalled();
    expect(witnessAsk).not.toHaveBeenCalled();
    agent.setCapturing(false);
    await agent.tick();
    expect(speak).toHaveBeenCalledOnce();
  });

  it("drops a draft that lands after a capture started: not chained, not spoken", async () => {
    const { agent, witnessAsk } = setup();
    let land!: (a: typeof ASK) => void;
    draft.mockReturnValue(new Promise((r) => (land = r)));
    const tick = agent.tick();
    agent.setCapturing(true);
    land(ASK);
    await tick;
    expect(witnessAsk).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
  });

  it("cuts off an ask being spoken when a capture starts", () => {
    const { agent } = setup();
    agent.setCapturing(true);
    expect(stopSpeaking).toHaveBeenCalledOnce();
    agent.setCapturing(false);
    expect(stopSpeaking).toHaveBeenCalledOnce();
  });
});
