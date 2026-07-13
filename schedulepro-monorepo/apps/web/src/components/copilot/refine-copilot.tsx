"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import {
  applyRefineOps,
  validateAndRepair,
  type GeneratedSchedule,
  type RepairLogEntry,
} from "../../lib/schedule-generator/pipeline";
import {
  diffSchedules,
  type ScheduleDiff,
} from "../../lib/schedule-generator/schedule-diff";
import type {
  RefineOp,
  RefineResponse,
} from "../../lib/schedule-generator/stage-schemas";
import { PendingChangeCard } from "./pending-change-card";
import { DEFAULT_QUICK_ACTIONS, type QuickAction } from "./quick-actions";

/**
 * RefineCopilot — the shared refine-chat used by Build Studio and
 * Generator Studio. One implementation so the two copilots cannot
 * drift.
 *
 * Contract:
 *   - The STUDIO owns the chat transcript (persisted in its
 *     localStorage draft); the component owns only input/busy state.
 *   - Refine responses become a PENDING PROPOSAL (diff preview card)
 *     — nothing touches the schedule until the user clicks Apply.
 *     onApply then fires with the precomputed applied+repaired
 *     schedule; the studio maps it into its own state (Gen*
 *     directly, or via its Instantiated* bridges).
 *   - If the schedule changes while a proposal is pending (table
 *     edit, undo), the proposal is recomputed against the new
 *     schedule from its stored ops, so the card always previews
 *     exactly what Apply will produce.
 *   - Pending proposals are NOT persisted: a reload drops them
 *     (safe default — never half-applied).
 *   - Keep the component MOUNTED (hidden) when its tab is inactive:
 *     input text and in-flight refine requests must survive tab
 *     switches, exactly as they did when this state lived in the
 *     studios.
 */

interface PendingRefine {
  summary: string;
  ops: RefineOp[];
  /** Schedule reference the proposal was computed against. */
  baseSchedule: GeneratedSchedule;
  /** Precomputed applyRefineOps + validateAndRepair result. */
  next: GeneratedSchedule;
  diff: ScheduleDiff;
  applied: number;
  skipped: string[];
  warnings: string[];
  repairs: RepairLogEntry[];
}

function computePending(
  schedule: GeneratedSchedule,
  ops: RefineOp[],
  summary: string
): PendingRefine {
  const appliedResult = applyRefineOps(schedule, ops);
  const repaired = validateAndRepair(appliedResult.schedule);
  return {
    summary,
    ops,
    baseSchedule: schedule,
    next: repaired.schedule,
    diff: diffSchedules(schedule, repaired.schedule),
    applied: appliedResult.applied,
    skipped: appliedResult.skipped,
    warnings: appliedResult.warnings,
    repairs: repaired.repairs,
  };
}

export interface CopilotChatMessage {
  role: "user" | "assistant";
  text: string;
}

/** Optional project context serialized into the refine prompt. */
export interface RefineContext {
  projectName?: string;
  durationMonths?: number;
  startDate?: string;
  notes?: string;
}

export interface RefineApplyPayload {
  /** Post applyRefineOps + validateAndRepair. */
  schedule: GeneratedSchedule;
  repairs: RepairLogEntry[];
  applied: number;
  skipped: string[];
  /** The model's one-line summary of the change. */
  summary: string;
}

export interface RefineCopilotHandle {
  /** Append text to the input (node-click code reference) and focus. */
  insertText(text: string): void;
  /** Programmatically send an instruction (Fix-with-copilot buttons). */
  sendInstruction(text: string): void;
  focus(): void;
}

interface RefineCopilotProps {
  /** Current schedule in Gen form; null disables the input. */
  schedule: GeneratedSchedule | null;
  chat: CopilotChatMessage[];
  onChatChange: React.Dispatch<React.SetStateAction<CopilotChatMessage[]>>;
  onApply: (payload: RefineApplyPayload) => void;
  placeholder?: string;
  disabledPlaceholder?: string;
  /** Shown at the top of the transcript while schedule is null. */
  emptyStateText?: string;
  /** Preset chips above the input; [] hides the row. */
  quickActions?: QuickAction[];
  /** Optional project context sent with every refine request. */
  context?: RefineContext;
}

export const RefineCopilot = forwardRef<RefineCopilotHandle, RefineCopilotProps>(
  function RefineCopilot(
    {
      schedule,
      chat,
      onChatChange,
      onApply,
      placeholder = 'e.g. "compress commissioning to 60 days"',
      disabledPlaceholder = "Seed a schedule first…",
      emptyStateText,
      quickActions = DEFAULT_QUICK_ACTIONS,
      context,
    },
    ref
  ) {
    const [chatInput, setChatInput] = useState("");
    const [busy, setBusy] = useState(false);
    const [pending, setPending] = useState<PendingRefine | null>(null);
    const chatEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // The send path reads the latest schedule via a ref so a
    // programmatic sendInstruction never closes over a stale prop.
    const scheduleRef = useRef(schedule);
    scheduleRef.current = schedule;
    const busyRef = useRef(busy);
    busyRef.current = busy;
    const contextRef = useRef(context);
    contextRef.current = context;
    // Handlers read pending via a ref and NEVER do work inside a
    // setPending updater — updaters must stay pure (StrictMode runs
    // them twice, which would double-fire onApply/chat messages).
    const pendingRef = useRef(pending);
    pendingRef.current = pending;

    useEffect(() => {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }, [chat, pending]);

    // Staleness guard: if the schedule changed under a pending
    // proposal (table edit, undo/redo), recompute it from the stored
    // ops so Apply lands on the CURRENT state. applyRefineOps is
    // defensive, so ops referencing now-missing codes just become
    // skipped; if nothing survives, auto-discard with a note.
    useEffect(() => {
      const prev = pendingRef.current;
      if (!prev || !schedule || schedule === prev.baseSchedule) return;
      const next = computePending(schedule, prev.ops, prev.summary);
      if (next.applied === 0 && next.diff.isEmpty) {
        setPending(null);
        onChatChange((msgs) => [
          ...msgs,
          {
            role: "assistant",
            text: `Discarded proposal "${prev.summary}" — the schedule changed and none of the proposed edits still apply.`,
          },
        ]);
      } else {
        setPending(next);
      }
    }, [schedule, onChatChange]);

    const send = useCallback(
      async (raw: string) => {
        const instruction = raw.trim();
        const current = scheduleRef.current;
        if (!instruction || !current || busyRef.current) return;
        setChatInput("");
        // A new instruction supersedes any unresolved proposal.
        const superseded = pendingRef.current;
        if (superseded) {
          setPending(null);
          onChatChange((msgs) => [
            ...msgs,
            {
              role: "assistant",
              text: `Discarded the earlier proposal "${superseded.summary}" — superseded by your new instruction.`,
            },
          ]);
        }
        onChatChange((prev) => [...prev, { role: "user", text: instruction }]);
        setBusy(true);
        try {
          const res = await fetch("/api/generate-schedule/refine", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              instruction,
              schedule: current,
              context: contextRef.current,
            }),
          });
          if (!res.ok) {
            const payload = (await res.json().catch(() => null)) as {
              error?: string;
            } | null;
            throw new Error(payload?.error ?? `refine failed (${res.status})`);
          }
          const refine = (await res.json()) as RefineResponse;
          if (refine.ops.length === 0) {
            onChatChange((prev) => [
              ...prev,
              { role: "assistant", text: refine.summary },
            ]);
            return;
          }
          // Preview, don't apply: compute against the LATEST schedule
          // (it may have changed while the model was thinking).
          const base = scheduleRef.current ?? current;
          setPending(computePending(base, refine.ops, refine.summary));
        } catch (e) {
          onChatChange((prev) => [
            ...prev,
            {
              role: "assistant",
              text: `Couldn't apply that: ${e instanceof Error ? e.message : "unknown error"}. Try rephrasing.`,
            },
          ]);
        } finally {
          setBusy(false);
        }
      },
      [onChatChange]
    );

    const handleApply = useCallback(() => {
      const prev = pendingRef.current;
      if (!prev) return;
      setPending(null);
      onApply({
        schedule: prev.next,
        repairs: prev.repairs,
        applied: prev.applied,
        skipped: prev.skipped,
        summary: prev.summary,
      });
      const skippedNote =
        prev.skipped.length > 0
          ? ` (${prev.skipped.length} ops skipped: ${prev.skipped[0]}${prev.skipped.length > 1 ? "…" : ""})`
          : "";
      onChatChange((msgs) => [
        ...msgs,
        {
          role: "assistant",
          text: `${prev.summary} — ${prev.applied} change(s) applied${skippedNote}.`,
        },
      ]);
    }, [onApply, onChatChange]);

    const handleDiscard = useCallback(() => {
      const prev = pendingRef.current;
      if (!prev) return;
      setPending(null);
      onChatChange((msgs) => [
        ...msgs,
        { role: "assistant", text: `Discarded proposal: ${prev.summary}` },
      ]);
    }, [onChatChange]);

    useImperativeHandle(
      ref,
      () => ({
        insertText(text: string) {
          setChatInput((prev) =>
            prev.endsWith(" ") || prev === "" ? `${prev}${text} ` : `${prev} ${text} `
          );
          textareaRef.current?.focus();
        },
        sendInstruction(text: string) {
          void send(text);
        },
        focus() {
          textareaRef.current?.focus();
        },
      }),
      [send]
    );

    const enabled = schedule !== null;

    return (
      <div style={chatPaneStyle}>
        <div style={chatScrollStyle}>
          {!enabled && emptyStateText && (
            <div style={chatAssistantStyle}>{emptyStateText}</div>
          )}
          {chat.map((m, i) => (
            <div
              key={i}
              style={m.role === "user" ? chatUserStyle : chatAssistantStyle}
            >
              {m.text}
            </div>
          ))}
          {busy && <div style={chatAssistantStyle}>Thinking…</div>}
          {pending && (
            <PendingChangeCard
              summary={pending.summary}
              diff={pending.diff}
              skipped={pending.skipped}
              warnings={pending.warnings}
              repairs={pending.repairs}
              onApply={handleApply}
              onDiscard={handleDiscard}
              busy={busy}
            />
          )}
          <div ref={chatEndRef} />
        </div>
        {enabled && quickActions.length > 0 && (
          <div style={chipRowStyle}>
            {quickActions.map((qa) => (
              <button
                key={qa.id}
                type="button"
                onClick={() => {
                  // Schedule-aware actions compute concrete targets
                  // (e.g. the actual open-ended codes) at click time.
                  const current = scheduleRef.current;
                  setChatInput(
                    qa.buildInstruction && current
                      ? qa.buildInstruction(current)
                      : qa.instruction
                  );
                  textareaRef.current?.focus();
                }}
                disabled={busy}
                style={actionChipStyle}
                title={qa.instruction}
              >
                {qa.label}
              </button>
            ))}
          </div>
        )}
        <div
          style={{
            ...chatInputRowStyle,
            borderTop:
              enabled && quickActions.length > 0
                ? "none"
                : "1px solid #e2e8f0",
          }}
        >
          <textarea
            ref={textareaRef}
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(chatInput);
              }
            }}
            placeholder={enabled ? placeholder : disabledPlaceholder}
            style={chatTextareaStyle}
            rows={2}
            disabled={busy || !enabled}
          />
          <button
            type="button"
            onClick={() => void send(chatInput)}
            disabled={busy || !chatInput.trim() || !enabled}
            style={chatSendBtnStyle}
          >
            ➤
          </button>
        </div>
      </div>
    );
  }
);

// ── Styles (moved verbatim from the studios) ───────────────

const chatPaneStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  minHeight: 0,
};

const chatScrollStyle: React.CSSProperties = {
  flex: 1,
  overflow: "auto",
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 8,
};

const chatUserStyle: React.CSSProperties = {
  alignSelf: "flex-end",
  maxWidth: "85%",
  background: "#2563eb",
  color: "#fff",
  padding: "8px 12px",
  borderRadius: "12px 12px 2px 12px",
  fontSize: "0.82rem",
  lineHeight: 1.4,
};

const chatAssistantStyle: React.CSSProperties = {
  alignSelf: "flex-start",
  maxWidth: "90%",
  background: "#f1f5f9",
  color: "#0f172a",
  padding: "8px 12px",
  borderRadius: "12px 12px 12px 2px",
  fontSize: "0.82rem",
  lineHeight: 1.4,
};

const chipRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 6,
  flexWrap: "wrap",
  padding: "8px 12px 0",
  borderTop: "1px solid #e2e8f0",
};

const actionChipStyle: React.CSSProperties = {
  fontSize: "0.7rem",
  fontWeight: 600,
  padding: "3px 10px",
  borderRadius: 12,
  border: "1px solid #cbd5e1",
  background: "#f8fafc",
  color: "#475569",
  cursor: "pointer",
};

const chatInputRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  padding: 12,
};

const chatTextareaStyle: React.CSSProperties = {
  flex: 1,
  padding: "8px 10px",
  borderRadius: 8,
  border: "1px solid #cbd5e1",
  fontSize: "0.82rem",
  resize: "none",
  fontFamily: "inherit",
};

const chatSendBtnStyle: React.CSSProperties = {
  width: 40,
  borderRadius: 8,
  border: "none",
  background: "#2563eb",
  color: "#fff",
  fontSize: 16,
  cursor: "pointer",
};
