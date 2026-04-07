"use client";

import { useState } from "react";
import { ScheduleChat } from "./schedule-chat";
import { ScheduleGenerator } from "./schedule-generator";

interface Props {
  projectId: string;
  engineBaseUrl: string;
  apiBaseUrl: string;
}

export function ScheduleAiTabs({ projectId, engineBaseUrl, apiBaseUrl }: Props) {
  const [tab, setTab] = useState<"generate" | "chat">("generate");

  return (
    <div>
      <div
        style={{
          display: "flex",
          gap: 0,
          borderBottom: "2px solid #e2e8f0",
          marginBottom: 20,
        }}
      >
        {(
          [
            ["generate", "AI Schedule Generator"],
            ["chat", "Schedule Chat (RAG)"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            type="button"
            style={{
              padding: "10px 20px",
              fontSize: 13,
              fontWeight: tab === id ? 700 : 400,
              color: tab === id ? "#0f766e" : "#64748b",
              background: "none",
              border: "none",
              borderBottom:
                tab === id
                  ? "2px solid #0f766e"
                  : "2px solid transparent",
              marginBottom: -2,
              cursor: "pointer",
              transition: "color 0.15s",
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "generate" && (
        <ScheduleGenerator
          projectId={projectId}
          engineBaseUrl={engineBaseUrl}
          apiBaseUrl={apiBaseUrl}
        />
      )}

      {tab === "chat" && (
        <ScheduleChat
          projectId={projectId}
          engineBaseUrl={engineBaseUrl}
        />
      )}
    </div>
  );
}
