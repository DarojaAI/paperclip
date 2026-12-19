/**
 * Launch policy persisted next to a Hermes session ID.
 *
 * Hermes freezes the creation flags of a gateway session (`launch_request`)
 * and refuses `--resume` when the new command line asks for a different
 * model, provider, toolsets, max-turns, checkpoints, source or yolo mode.
 * The adapter therefore records the flags it created a session with and only
 * resumes while the flags it would pass now are identical.
 */

export interface HermesSessionLaunchPolicy {
  model: string;
  provider?: string;
  toolsets?: string;
  maxTurns?: number;
  checkpoints?: boolean;
  source: string;
  yolo: boolean;
}

export interface HermesSessionLaunchPolicyInput {
  model: string;
  /** Resolved provider; `"auto"` means no `--provider` flag is passed. */
  provider?: string | null;
  toolsets?: string | null;
  maxTurns?: number | null;
  checkpoints?: boolean;
  source?: string;
  yolo?: boolean;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Build the canonical policy for the flags the adapter is about to pass. */
export function buildHermesSessionLaunchPolicy(
  input: HermesSessionLaunchPolicyInput,
): HermesSessionLaunchPolicy {
  const policy: HermesSessionLaunchPolicy = {
    model: input.model,
    source: input.source ?? "tool",
    yolo: input.yolo ?? true,
  };
  const provider = nonEmptyString(input.provider);
  if (provider && provider !== "auto") policy.provider = provider;
  const toolsets = nonEmptyString(input.toolsets);
  if (toolsets) policy.toolsets = toolsets;
  if (typeof input.maxTurns === "number" && input.maxTurns > 0) policy.maxTurns = input.maxTurns;
  if (input.checkpoints === true) policy.checkpoints = true;
  return policy;
}

/**
 * Read a stored policy. Returns null when the stored value is missing or
 * malformed: such sessions are legacy and have no recorded policy to compare.
 */
export function readHermesSessionLaunchPolicy(raw: unknown): HermesSessionLaunchPolicy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const model = nonEmptyString(record.model);
  const source = nonEmptyString(record.source);
  if (!model || !source) return null;
  if (typeof record.yolo !== "boolean") return null;

  const policy: HermesSessionLaunchPolicy = { model, source, yolo: record.yolo };

  if ("provider" in record && record.provider !== null && record.provider !== undefined) {
    const provider = nonEmptyString(record.provider);
    if (!provider) return null;
    policy.provider = provider;
  }
  if ("toolsets" in record && record.toolsets !== null && record.toolsets !== undefined) {
    const toolsets = nonEmptyString(record.toolsets);
    if (!toolsets) return null;
    policy.toolsets = toolsets;
  }
  if ("maxTurns" in record && record.maxTurns !== null && record.maxTurns !== undefined) {
    if (typeof record.maxTurns !== "number" || !Number.isFinite(record.maxTurns)) return null;
    policy.maxTurns = record.maxTurns;
  }
  if ("checkpoints" in record && record.checkpoints !== null && record.checkpoints !== undefined) {
    if (typeof record.checkpoints !== "boolean") return null;
    if (record.checkpoints) policy.checkpoints = true;
  }
  return policy;
}

/** Names of the flags that differ between two policies. */
export function hermesSessionLaunchPolicyDiff(
  previous: HermesSessionLaunchPolicy,
  current: HermesSessionLaunchPolicy,
): Array<keyof HermesSessionLaunchPolicy> {
  const keys: Array<keyof HermesSessionLaunchPolicy> = [
    "model",
    "provider",
    "toolsets",
    "maxTurns",
    "checkpoints",
    "source",
    "yolo",
  ];
  return keys.filter((key) => previous[key] !== current[key]);
}

export function hermesSessionLaunchPoliciesMatch(
  previous: HermesSessionLaunchPolicy,
  current: HermesSessionLaunchPolicy,
): boolean {
  return hermesSessionLaunchPolicyDiff(previous, current).length === 0;
}
