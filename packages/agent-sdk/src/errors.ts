/**
 * What an agent can fail with. The platform turns each into a failed run (nobody is charged); only `AgentFailure.publicReason` is ever shown to a person.
 */

/** A failure the agent chose: `reason` is for the logs, `publicReason` (optional) is a sentence that is safe to show the agent's owner. */
export class AgentFailure extends Error {
  readonly publicReason?: string;
  constructor(reason: string, publicReason?: string) {
    super(reason);
    this.name = "AgentFailure";
    this.publicReason = publicReason;
  }
}

/** The agent reached for something its definition did not declare (a chain, a host, a model). */
export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionError";
  }
}

/** The agent made more calls (or bigger ones) than a run may. */
export class LimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LimitError";
  }
}

/** The run took longer than the agent's `timeoutMs`. */
export class TimeoutError extends Error {
  constructor(message = "the agent ran out of time") {
    super(message);
    this.name = "TimeoutError";
  }
}

const SDK_ERRORS = [AgentFailure, PermissionError, LimitError, TimeoutError] as const;

/**
 * The SDK error an exception is, or is caused by. viem wraps whatever a transport throws (and an agent may wrap what it catches), so the platform and the
 * tests look through the `cause` chain instead of trusting the class of the outermost error.
 */
export function findSdkError(error: unknown): AgentFailure | PermissionError | LimitError | TimeoutError | undefined {
  let e: unknown = error;
  for (let depth = 0; e && depth < 8; depth++) {
    if (SDK_ERRORS.some((c) => e instanceof c)) return e as AgentFailure | PermissionError | LimitError | TimeoutError;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}
