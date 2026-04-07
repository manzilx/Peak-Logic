"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { Button } from "@schedulepro/ui";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
}

interface ScheduleChatProps {
  projectId: string;
  engineBaseUrl: string;
}

export function ScheduleChat({ projectId, engineBaseUrl }: ScheduleChatProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isIndexing, setIsIndexing] = useState(false);
  const [indexed, setIndexed] = useState(false);
  const [indexStats, setIndexStats] = useState<{
    total_indexed: number;
    activities: number;
    delay_events: number;
  } | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleIndex = async () => {
    setIsIndexing(true);
    setIndexError(null);
    try {
      const res = await fetch(`${engineBaseUrl}/ai/index`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_id: projectId }),
      });
      if (!res.ok) throw new Error(`Indexing failed: ${res.status}`);
      const data = await res.json();
      setIndexStats(data);
      setIndexed(true);
    } catch (e) {
      setIndexError(e instanceof Error ? e.message : "Indexing failed");
    } finally {
      setIsIndexing(false);
    }
  };

  const sendMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || isLoading) return;

      const userMsg: Message = {
        id: `user-${Date.now()}`,
        role: "user",
        content: text.trim(),
      };

      const newMessages = [...messages, userMsg];
      setMessages(newMessages);
      setInput("");
      setIsLoading(true);
      setChatError(null);

      const assistantId = `assistant-${Date.now()}`;
      setMessages((prev) => [
        ...prev,
        { id: assistantId, role: "assistant", content: "" },
      ]);

      try {
        // Stream from the Python engine directly
        const res = await fetch(`${engineBaseUrl}/ai/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            project_id: projectId,
            messages: newMessages.map((m) => ({
              role: m.role,
              content: m.content,
            })),
            stream: true,
          }),
        });

        if (!res.ok) {
          throw new Error(`Chat failed: ${res.status}`);
        }

        const reader = res.body?.getReader();
        if (!reader) throw new Error("No response stream");

        const decoder = new TextDecoder();
        let fullContent = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split("\n");

          for (const line of lines) {
            if (line.startsWith("data: ")) {
              const data = line.slice(6);
              if (data === "[DONE]") continue;
              fullContent += data;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, content: fullContent } : m
                )
              );
            }
          }
        }
      } catch (e) {
        setChatError(e instanceof Error ? e.message : "Chat failed");
        // Remove the empty assistant message on error
        setMessages((prev) => prev.filter((m) => m.id !== assistantId));
      } finally {
        setIsLoading(false);
      }
    },
    [messages, isLoading, engineBaseUrl, projectId]
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage(input);
  };

  const suggestedQuestions = [
    "What activities are on the critical path?",
    "Which activities have zero or negative float?",
    "Summarize the delay events and their EOT impact",
    "What is the project completion date?",
    "Are there any concurrent delays?",
    "Which activities are at risk of delaying the project?",
  ];

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "calc(100vh - 200px)",
        minHeight: 500,
      }}
    >
      {/* Index Banner */}
      {!indexed && (
        <div
          className="card"
          style={{
            marginBottom: "1rem",
            background: "#f0f9ff",
            border: "1px solid #bae6fd",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>
                Index Schedule Data
              </div>
              <div style={{ fontSize: 13, color: "#64748b" }}>
                Embed activities, dependencies, and delay events into the vector
                store for AI-powered analysis
              </div>
            </div>
            <Button onClick={() => void handleIndex()} disabled={isIndexing}>
              {isIndexing ? "Indexing..." : "Index Project"}
            </Button>
          </div>
          {indexError && (
            <p className="error-text" style={{ marginTop: 8 }}>
              {indexError}
            </p>
          )}
        </div>
      )}

      {/* Index Stats */}
      {indexStats && (
        <div className="row" style={{ gap: "0.75rem", marginBottom: "1rem" }}>
          <div
            className="card"
            style={{
              flex: 1,
              textAlign: "center",
              padding: "8px 12px",
              background: "#f0fdf4",
            }}
          >
            <div
              style={{
                fontSize: "1.25rem",
                fontWeight: 700,
                color: "#16a34a",
              }}
            >
              {indexStats.total_indexed}
            </div>
            <div style={{ fontSize: 11, color: "#64748b" }}>Docs Indexed</div>
          </div>
          <div
            className="card"
            style={{
              flex: 1,
              textAlign: "center",
              padding: "8px 12px",
              background: "#f0fdf4",
            }}
          >
            <div
              style={{
                fontSize: "1.25rem",
                fontWeight: 700,
                color: "#16a34a",
              }}
            >
              {indexStats.activities}
            </div>
            <div style={{ fontSize: 11, color: "#64748b" }}>Activities</div>
          </div>
          <div
            className="card"
            style={{
              flex: 1,
              textAlign: "center",
              padding: "8px 12px",
              background: "#f0fdf4",
            }}
          >
            <div
              style={{
                fontSize: "1.25rem",
                fontWeight: 700,
                color: "#16a34a",
              }}
            >
              {indexStats.delay_events}
            </div>
            <div style={{ fontSize: 11, color: "#64748b" }}>Delay Events</div>
          </div>
        </div>
      )}

      {/* Messages Area */}
      <div
        className="card"
        style={{
          flex: 1,
          overflowY: "auto",
          padding: 16,
          display: "flex",
          flexDirection: "column",
          gap: 12,
          marginBottom: "1rem",
        }}
      >
        {messages.length === 0 && (
          <div style={{ textAlign: "center", padding: "2rem 1rem" }}>
            <h3 style={{ color: "#64748b", marginBottom: 8 }}>
              Schedule AI Assistant
            </h3>
            <p style={{ color: "#94a3b8", fontSize: 14, marginBottom: 24 }}>
              Ask questions about your schedule, critical path, delays, EOT
              entitlements, and more.
              {!indexed &&
                " Click 'Index Project' above to load your schedule data."}
            </p>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 8,
                maxWidth: 600,
                margin: "0 auto",
              }}
            >
              {suggestedQuestions.map((q, i) => (
                <button
                  key={i}
                  onClick={() => void sendMessage(q)}
                  style={{
                    padding: "10px 14px",
                    border: "1px solid #e2e8f0",
                    borderRadius: 8,
                    background: "#f8fafc",
                    cursor: "pointer",
                    fontSize: 13,
                    textAlign: "left",
                    color: "#334155",
                    lineHeight: 1.4,
                  }}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => (
          <div
            key={msg.id}
            style={{
              display: "flex",
              justifyContent:
                msg.role === "user" ? "flex-end" : "flex-start",
            }}
          >
            <div
              style={{
                maxWidth: "80%",
                padding: "10px 14px",
                borderRadius:
                  msg.role === "user"
                    ? "12px 12px 2px 12px"
                    : "12px 12px 12px 2px",
                background: msg.role === "user" ? "#0f172a" : "#f1f5f9",
                color: msg.role === "user" ? "#fff" : "#0f172a",
                fontSize: 14,
                lineHeight: 1.6,
                whiteSpace: "pre-wrap",
              }}
            >
              {msg.role === "assistant" && (
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    color: "#3b82f6",
                    marginBottom: 4,
                  }}
                >
                  Peak Logic AI
                </div>
              )}
              {msg.content || (isLoading ? "Analyzing schedule..." : "")}
            </div>
          </div>
        ))}

        {chatError && (
          <div
            style={{
              padding: "10px 14px",
              borderRadius: 8,
              background: "#fef2f2",
              color: "#dc2626",
              fontSize: 13,
            }}
          >
            Error: {chatError}
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Input Area */}
      <form onSubmit={handleSubmit} style={{ display: "flex", gap: 8 }}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask about your schedule, critical path, delays, EOT..."
          style={{
            flex: 1,
            padding: "12px 16px",
            borderRadius: 10,
            border: "1px solid #cbd5e1",
            fontSize: 14,
            outline: "none",
            background: "#fff",
          }}
          disabled={isLoading}
        />
        <Button type="submit" disabled={isLoading || !input.trim()}>
          {isLoading ? "..." : "Send"}
        </Button>
      </form>
    </div>
  );
}
