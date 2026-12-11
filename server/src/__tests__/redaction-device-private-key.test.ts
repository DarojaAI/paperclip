import { describe, expect, it } from "vitest";
import { REDACTED_EVENT_VALUE, redactAgentAdapterConfig, redactEventPayload, restoreRedactedDeviceKey } from "../redaction.js";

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

  it("keeps the stored key when the placeholder is echoed back", () => {
    const out = restoreRedactedDeviceKey({ url: "u", devicePrivateKeyPem: REDACTED_EVENT_VALUE }, { devicePrivateKeyPem: SENTINEL });
    expect(out).toEqual({ url: "u", devicePrivateKeyPem: SENTINEL });
  });

  it("drops the placeholder when no key is stored", () => {
    const out = restoreRedactedDeviceKey({ devicePrivateKeyPem: REDACTED_EVENT_VALUE }, {});
    expect("devicePrivateKeyPem" in out).toBe(false);
  });

  it("leaves a real new key untouched", () => {
    const out = restoreRedactedDeviceKey({ devicePrivateKeyPem: "NEW-KEY" }, { devicePrivateKeyPem: SENTINEL });
    expect(out.devicePrivateKeyPem).toBe("NEW-KEY");
  });
});
