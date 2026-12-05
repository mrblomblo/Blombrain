export type ApprovalDecision = "approved" | "approved_all_turn" | "rejected";

export interface ApprovalResolution {
  decision: ApprovalDecision;
  allowNetwork?: boolean;
  editedCommand?: string;
}

export interface PendingToolApproval {
  conversationId: string;
  callId: string;
  toolName: string;
  eventPayload: Record<string, any>;
  resolve: (resolution: ApprovalResolution) => void;
}

const pendingApprovals = new Map<string, PendingToolApproval>();

export function getPendingApprovals(conversationId?: string): Record<string, any>[] {
  const results: Record<string, any>[] = [];
  for (const entry of pendingApprovals.values()) {
    if (!conversationId || entry.conversationId === conversationId) {
      results.push(entry.eventPayload);
    }
  }
  return results;
}

export function resolveToolApproval(
  callId: string,
  decision: ApprovalDecision,
  options?: { allowNetwork?: boolean; editedCommand?: string }
): boolean {
  const entry = pendingApprovals.get(callId);
  if (!entry) return false;
  pendingApprovals.delete(callId);
  entry.resolve({
    decision,
    allowNetwork: options?.allowNetwork,
    editedCommand: options?.editedCommand,
  });
  return true;
}

export interface RequestToolApprovalParams {
  conversationId?: string;
  callId?: string;
  toolName: string;
  args: Record<string, any>;
  diffPreview?: string;
  commandPreview?: string;
  cwd?: string;
  message?: string;
  sandboxKind?: string;
  sandboxReadOnly?: boolean;
  allowNetworkDefault?: boolean;
  networkHint?: boolean;
  editableCommand?: boolean;
  emitEvent?: (type: string, payload: Record<string, any>) => void;
  abortSignal?: AbortSignal;
}

export async function requestToolApprovalWithOptions(
  params: RequestToolApprovalParams
): Promise<ApprovalResolution> {
  const callId = params.callId || `approval_${Date.now()}`;
  const conversationId = params.conversationId || "";

  if (!params.emitEvent) {
    // If running in a headless context without an SSE emitter, fail safe by rejecting
    return { decision: "rejected" };
  }

  const eventPayload: Record<string, any> = {
    type: "tool_execution",
    callId,
    toolName: params.toolName,
    args: params.args,
    cacheable: false,
    status: "awaiting_approval",
    diffPreview: params.diffPreview,
    commandPreview: params.commandPreview,
    cwd: params.cwd,
    message: params.message || "Waiting for user approval...",
    ...(params.sandboxKind ? { sandboxKind: params.sandboxKind } : {}),
    ...(params.sandboxReadOnly !== undefined ? { sandboxReadOnly: params.sandboxReadOnly } : {}),
    ...(params.allowNetworkDefault !== undefined
      ? { allowNetworkDefault: params.allowNetworkDefault }
      : {}),
    ...(params.networkHint !== undefined ? { networkHint: params.networkHint } : {}),
    ...(params.editableCommand ? { editableCommand: true } : {}),
  };

  return new Promise<ApprovalResolution>((resolve) => {
    let settled = false;
    const finish = (resolution: ApprovalResolution) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.abortSignal?.removeEventListener("abort", onAbort);
      pendingApprovals.delete(callId);
      resolve(resolution);
    };

    const onAbort = () => finish({ decision: "rejected" });
    if (params.abortSignal?.aborted) {
      finish({ decision: "rejected" });
      return;
    }
    params.abortSignal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({ decision: "rejected" });
    }, 10 * 60_000);

    pendingApprovals.set(callId, {
      conversationId,
      callId,
      toolName: params.toolName,
      eventPayload,
      resolve: finish,
    });

    const { type: _omitType, ...emitPayload } = eventPayload;
    params.emitEvent!("tool_execution", emitPayload);
  });
}

export async function requestToolApproval(
  params: RequestToolApprovalParams
): Promise<ApprovalDecision> {
  const res = await requestToolApprovalWithOptions(params);
  return res.decision;
}
