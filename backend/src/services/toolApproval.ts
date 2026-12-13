export type ApprovalDecision = "approved" | "approved_all_turn" | "rejected";
export type ApprovalPersistScope = "once" | "conversation" | "folder" | "global";

export interface ApprovalResolution {
  decision: ApprovalDecision;
  approvalScope?: ApprovalPersistScope;
  allowNetwork?: boolean;
  editedCommand?: string;
  rejectFeedback?: string;
}

export interface PendingToolApproval {
  conversationId: string;
  callId: string;
  toolName: string;
  eventPayload: Record<string, any>;
  resolve: (resolution: ApprovalResolution) => void;
}

export interface ApprovalTimingCallbacks {
  onStart: (callId: string, at: number) => void;
  onEnd: (callId: string, at: number, waitMs: number) => void;
}

const pendingApprovals = new Map<string, PendingToolApproval>();
const approvalTimingSubscribers = new Map<string, Set<ApprovalTimingCallbacks>>();

/**
 * Subscribe to exact approval wait start/end timestamps for a conversation so turn and tool
 * timers can exclude all time spent waiting for user approval.
 */
export function subscribeApprovalTiming(
  conversationId: string,
  callbacks: ApprovalTimingCallbacks,
): () => void {
  if (!conversationId) return () => {};
  let set = approvalTimingSubscribers.get(conversationId);
  if (!set) {
    set = new Set();
    approvalTimingSubscribers.set(conversationId, set);
  }
  set.add(callbacks);
  return () => {
    const current = approvalTimingSubscribers.get(conversationId);
    if (!current) return;
    current.delete(callbacks);
    if (current.size === 0) {
      approvalTimingSubscribers.delete(conversationId);
    }
  };
}

function notifyApprovalStart(conversationId: string, callId: string, at: number) {
  const subs = approvalTimingSubscribers.get(conversationId);
  if (!subs) return;
  for (const sub of subs) {
    try {
      sub.onStart(callId, at);
    } catch { }
  }
}

function notifyApprovalEnd(conversationId: string, callId: string, at: number, waitMs: number) {
  const subs = approvalTimingSubscribers.get(conversationId);
  if (!subs) return;
  for (const sub of subs) {
    try {
      sub.onEnd(callId, at, waitMs);
    } catch { }
  }
}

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
  options?: {
    approvalScope?: ApprovalPersistScope;
    allowNetwork?: boolean;
    editedCommand?: string;
    rejectFeedback?: string;
  }
): boolean {
  const entry = pendingApprovals.get(callId);
  if (!entry) return false;
  pendingApprovals.delete(callId);
  entry.resolve({
    decision,
    approvalScope: options?.approvalScope,
    allowNetwork: options?.allowNetwork,
    editedCommand: options?.editedCommand,
    rejectFeedback: options?.rejectFeedback,
  });
  return true;
}

export function clearPendingApprovalsForConversation(conversationId: string): number {
  if (!conversationId) return 0;
  const matching: PendingToolApproval[] = [];
  for (const entry of pendingApprovals.values()) {
    if (entry.conversationId === conversationId) {
      matching.push(entry);
    }
  }
  for (const entry of matching) {
    pendingApprovals.delete(entry.callId);
    entry.resolve({ decision: "rejected" });
  }
  return matching.length;
}

export interface RequestToolApprovalParams {
  conversationId?: string;
  folderId?: string | null;
  folderName?: string | null;
  callId?: string;
  toolName: string;
  args: Record<string, any>;
  diffPreview?: string;
  commandPreview?: string;
  suggestedPattern?: string;
  suggestedMatchMode?: "prefix" | "exact";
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
    ...(params.suggestedPattern ? { suggestedPattern: params.suggestedPattern } : {}),
    ...(params.suggestedMatchMode ? { suggestedMatchMode: params.suggestedMatchMode } : {}),
    ...(params.folderId ? { folderId: params.folderId } : {}),
    ...(params.folderName ? { folderName: params.folderName } : {}),
  };

  return new Promise<ApprovalResolution>((resolve) => {
    let settled = false;
    let approvalStartedAt: number | null = null;
    const finish = (resolution: ApprovalResolution) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.abortSignal?.removeEventListener("abort", onAbort);
      pendingApprovals.delete(callId);
      if (approvalStartedAt !== null) {
        const endedAt = Date.now();
        notifyApprovalEnd(conversationId, callId, endedAt, Math.max(0, endedAt - approvalStartedAt));
      }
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

    approvalStartedAt = Date.now();
    notifyApprovalStart(conversationId, callId, approvalStartedAt);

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
