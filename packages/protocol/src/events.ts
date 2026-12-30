export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  costUsd?: number;
}

export type NormalizedEvent =
  | {
      kind: "session_init";
      sessionId: string;
      harnessType: string;
      model?: string;
    }
  | {
      kind: "assistant_text";
      text: string;
    }
  | {
      kind: "tool_use";
      callId: string;
      name: string;
      input: unknown;
    }
  | {
      kind: "tool_result";
      callId: string;
      output: string;
      isError: boolean;
    }
  | {
      kind: "usage";
      usage: UsageMetrics;
    }
  | {
      kind: "stage_transition";
      fromStage: string | null;
      toStage: string;
      reason?: string;
    }
  | {
      kind: "gate_opened";
      gateId: string;
      gateName: string;
      prompt: string;
      expectedOutputs: string;
    }
  | {
      kind: "gate_answered";
      gateId: string;
      gateName: string;
      answer: string;
      note?: string;
      answeredBy?: string;
    }
  | {
      kind: "user_message";
      messageId: string;
      content: string;
      author?: string;
    }
  | {
      kind: "run_status";
      status: "queued" | "running" | "paused_on_gate" | "succeeded" | "failed" | "cancelling" | "cancelled";
      reason?: string;
      /** Safe, redacted failure/placement diagnostics attached to a failed status. */
      metadata?: Record<string, unknown>;
    }
  | {
      kind: "run_completed";
      status: "succeeded" | "failed" | "paused_on_gate" | "cancelled";
      summary?: string;
      /** Set when the agent's CLI reports its usage along with its result. */
      usage?: UsageMetrics;
      outputs?: Record<string, unknown>;
    }
  | {
      kind: "error";
      code: string;
      message: string;
      fatal: boolean;
      /** Safe, redacted diagnostics such as classified cause and sandbox placement. */
      metadata?: Record<string, unknown>;
    };

export type ExecStreamChunk =
  | { stream: "stdout"; data: string }
  | { stream: "stderr"; data: string }
  | { stream: "exit"; code: number };
