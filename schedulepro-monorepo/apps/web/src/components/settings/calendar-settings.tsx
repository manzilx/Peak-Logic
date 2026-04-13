"use client";

import { useState, useCallback } from "react";

// ── Types ──────────────────────────────────────

interface CalendarData {
  id: string;
  name: string;
  workDays: number;
  hoursPerDay: number;
  isDefault: boolean;
}

interface CalendarSettingsProps {
  projectId: string;
  apiBaseUrl: string;
  calendar: CalendarData | null;
}

// ── Day config ─────────────────────────────────

const DAYS = [
  { label: "Mon", short: "M", bit: 1 },
  { label: "Tue", short: "T", bit: 2 },
  { label: "Wed", short: "W", bit: 4 },
  { label: "Thu", short: "T", bit: 8 },
  { label: "Fri", short: "F", bit: 16 },
  { label: "Sat", short: "S", bit: 32 },
  { label: "Sun", short: "S", bit: 64 },
] as const;

// ── Component ──────────────────────────────────

export function CalendarSettings({
  projectId,
  apiBaseUrl,
  calendar,
}: CalendarSettingsProps) {
  const [workDays, setWorkDays] = useState(calendar?.workDays ?? 63);
  const [hoursPerDay, setHoursPerDay] = useState(calendar?.hoursPerDay ?? 8.5);
  const [calendarId, setCalendarId] = useState(calendar?.id ?? "");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const dayCount = DAYS.filter((d) => workDays & d.bit).length;
  const weeklyHours = dayCount * hoursPerDay;

  const toggleDay = useCallback((bit: number) => {
    setWorkDays((prev) => prev ^ bit);
    setMessage(null);
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setMessage(null);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-User-Id": "demo-user",
        "X-Org-Id": "demo-org",
        "X-Role": "owner",
      };

      if (calendarId) {
        // Update existing calendar
        const res = await fetch(`${apiBaseUrl}/calendars/${calendarId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ workDays, hoursPerDay }),
        });
        if (!res.ok) throw new Error(`Update failed: ${res.status}`);
        setMessage({ type: "success", text: "Calendar updated. Changes will apply to all schedule computations." });
      } else {
        // Create new calendar for project
        const res = await fetch(`${apiBaseUrl}/calendars`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            projectId,
            name: "Project Calendar",
            workDays,
            hoursPerDay,
            isDefault: true,
          }),
        });
        if (!res.ok) throw new Error(`Create failed: ${res.status}`);
        const created = await res.json();
        setCalendarId(created.id);
        setMessage({ type: "success", text: "Calendar created and set as default." });
      }
    } catch (e) {
      setMessage({
        type: "error",
        text: e instanceof Error ? e.message : "Failed to save calendar",
      });
    } finally {
      setSaving(false);
    }
  }, [calendarId, workDays, hoursPerDay, apiBaseUrl, projectId]);

  return (
    <div className="card" style={{ maxWidth: 640 }}>
      <h3 style={{ marginBottom: 4 }}>Work Calendar</h3>
      <p className="muted" style={{ fontSize: 13, marginBottom: "1.5rem" }}>
        Configure working days and hours. Changes affect CPM scheduling,
        delay analysis, what-if scenarios, and resource calculations across the project.
      </p>

      {/* Working Days */}
      <div style={{ marginBottom: "1.5rem" }}>
        <label style={{ display: "block", fontWeight: 600, fontSize: 13, marginBottom: 8 }}>
          Working Days
        </label>
        <div style={{ display: "flex", gap: 6 }}>
          {DAYS.map((day) => {
            const active = !!(workDays & day.bit);
            return (
              <button
                key={day.label}
                onClick={() => toggleDay(day.bit)}
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 10,
                  border: active ? "2px solid #0f172a" : "2px solid #e2e8f0",
                  background: active ? "#0f172a" : "#fff",
                  color: active ? "#fff" : "#94a3b8",
                  fontWeight: 700,
                  fontSize: 13,
                  cursor: "pointer",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 1,
                  transition: "all 0.15s ease",
                }}
              >
                <span>{day.label}</span>
              </button>
            );
          })}
        </div>
        <div style={{ fontSize: 12, color: "#64748b", marginTop: 6 }}>
          {dayCount} day{dayCount !== 1 ? "s" : ""} per week
        </div>
      </div>

      {/* Hours Per Day */}
      <div style={{ marginBottom: "1.5rem" }}>
        <label style={{ display: "block", fontWeight: 600, fontSize: 13, marginBottom: 8 }}>
          Hours Per Day
        </label>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <input
            type="number"
            value={hoursPerDay}
            min={1}
            max={24}
            step={0.5}
            onChange={(e) => {
              setHoursPerDay(parseFloat(e.target.value) || 8);
              setMessage(null);
            }}
            style={{
              width: 100,
              padding: "8px 12px",
              borderRadius: 8,
              border: "1px solid #cbd5e1",
              fontSize: 14,
              fontWeight: 600,
            }}
          />
          <span style={{ fontSize: 13, color: "#64748b" }}>
            hours/day
          </span>
        </div>
      </div>

      {/* Weekly Summary */}
      <div
        style={{
          padding: "12px 16px",
          background: "#f1f5f9",
          borderRadius: 10,
          marginBottom: "1.5rem",
          display: "flex",
          gap: "2rem",
          fontSize: 13,
        }}
      >
        <div>
          <span style={{ color: "#64748b" }}>Weekly hours: </span>
          <strong>{weeklyHours.toFixed(1)} hrs</strong>
        </div>
        <div>
          <span style={{ color: "#64748b" }}>Monthly hours: </span>
          <strong>{(weeklyHours * 4.33).toFixed(0)} hrs</strong>
        </div>
        <div>
          <span style={{ color: "#64748b" }}>Bitmask: </span>
          <code style={{ fontSize: 12 }}>{workDays}</code>
        </div>
      </div>

      {/* Save */}
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <button
          onClick={handleSave}
          disabled={saving || dayCount === 0}
          style={{
            padding: "10px 24px",
            borderRadius: 8,
            border: "none",
            background: saving ? "#94a3b8" : "#0f172a",
            color: "#fff",
            fontWeight: 700,
            fontSize: 14,
            cursor: saving || dayCount === 0 ? "not-allowed" : "pointer",
          }}
        >
          {saving ? "Saving..." : "Save Calendar"}
        </button>

        {message && (
          <span
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: message.type === "success" ? "#16a34a" : "#dc2626",
            }}
          >
            {message.text}
          </span>
        )}
      </div>
    </div>
  );
}
