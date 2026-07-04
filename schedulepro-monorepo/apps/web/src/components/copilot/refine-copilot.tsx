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
import type { RefineResponse } from "../../lib/schedule-generator/stage-schemas";

/**
 * RefineCopilot — the shared refine-chat used by Build Studio and
 * Generator Studio. One implementation so the two copilots cannot
 * drift.
 *
 * Contract:
 *   - The STUDIO owns the chat transcript (persisted in its
 *     localStorage draft); the component owns only input/busy state.
 *   - onApply fires with the applied+repaired schedule; the studio
 *     maps it into its own state (Gen* directly, or via its
 *     Instantiated* bridges).
 *   - Keep the component MOUNTED (hidden) when its tab is inactive:
 *     input text and in-flight refine requests must survive tab
 *     switches, exactly as they did when this state lived in the
 *     studios.
 */

export interface CopilotChatMessage {
  role: "user" | "assistant";
  text: string;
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
    },
    ref
  ) {
    const [chatInput, setChatInput] = useState("");
    const [busy, setBusy] = useState(false);
    const chatEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // The send path reads the latest schedule via a ref so a
    // programmatic sendInstruction never closes over a stale prop.
    const scheduleRef = useRef(schedule);
    scheduleRef.current = schedule;
    const busyRef = useRef(busy);
    busyRef.current = busy;

    useEffect(() => {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }, [chat]);

    const send = useCallback(
      async (raw: string) => {
        const instruction = raw.trim();
        const current = scheduleRef.current;
        if (!instruction || !current || busyRef.current) return;
        setChatInput("");
        onChatChange((prev) => [...prev, { role: "user", text: instruction }]);
        setBusy(true);
        try {
          const res = await fetch("/api/generate-schedule/refine", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ instruction, schedule: current }),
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
          const appliedResult = applyRefineOps(current, refine.ops);
          const repaired = validateAndRepair(appliedResult.schedule);
          onApply({
            schedule: repaired.schedule,
            repairs: repaired.repairs,
            applied: appliedResult.applied,
            skipped: appliedResult.skipped,
            summary: refine.summary,
          });
          const skippedNote =
            appliedResult.skipped.length > 0
              ? ` (${appliedResult.skipped.length} ops skipped: ${appliedResult.skipped[0]}${appliedResult.skipped.length > 1 ? "…" : ""})`
              : "";
          onChatChange((prev) => [
            ...prev,
            {
              role: "assistant",
              text: `${refine.summary} — ${appliedResult.applied} change(s) applied${skippedNote}.`,
            },
          ]);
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
      [onApply, onChatChange]
    );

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
          <div ref={chatEndRef} />
        </div>
        <div style={chatInputRowStyle}>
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

const chatInputRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  padding: 12,
  borderTop: "1px solid #e2e8f0",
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
