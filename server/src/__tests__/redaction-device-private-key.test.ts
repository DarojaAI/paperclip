import { describe, expect, it } from "vitest";
import { redactAgentAdapterConfig, redactEventPayload } from "../redaction.js";

describe("devicePrivateKeyPem redaction (DAR-3006)", () => {
  const SENTINEL = "TEST-NOT-A-REAL-KEY";

  it("redacts devicePrivateKeyPem in adapter config without env", () => {
    const out = redactAgentAdapterConfig({ url: "ws://x", devicePrivateKeyPem: SENTINEL });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(out.url).toBe("ws://x");
  });

  it("redacts devicePrivateKeyPem in adapter config with env", () => {
    const out = redactAgentAdapterConfig({ devicePrivateKeyPem: SENTINEL, env: { A: "1" } });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it("redacts nested and event payloads", () => {
    const out = redactEventPayload({ a: { devicePrivateKeyPem: SENTINEL } });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });
});
