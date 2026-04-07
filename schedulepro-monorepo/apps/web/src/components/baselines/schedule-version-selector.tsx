"use client";

import { useState } from "react";
import { useBaselines } from "../../lib/baseline-context";
import {
  createBaselineAction,
  setActiveBaselineAction,
} from "../../app/(workspace)/projects/[projectId]/baselines/actions";
import type { BaselineType } from "@schedulepro/contracts";

const TYPE_LABELS: Record<string, string> = {
  ORIGINAL: "Original Baseline",
  REBASELINE: "Re-baselined (Approved)",
  FORECAST: "Current Forecast",
};

const TYPE_COLORS: Record<string, string> = {
  ORIGINAL: "#3b82f6",
  REBASELINE: "#10b981",
  FORECAST: "#f59e0b",
};

export function ScheduleVersionSelector({ projectId }: { projectId: string }) {
  const {
    baselines,
    activeBaseline,
    comparisonBaselineId,
    setComparisonBaselineId,
    refresh,
  } = useBaselines();

  const [creating, setCreating] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState<BaselineType>("FORECAST");

  const grouped = {
    ORIGINAL: baselines.filter((b) => b.baselineType === "ORIGINAL"),
    FORECAST: baselines.filter((b) => b.baselineType === "FORECAST"),
    REBASELINE: baselines.filter((b) => b.baselineType === "REBASELINE"),
  };

  const handleCreate = async () => {
    if (!newName.trim()) return;
    setCreating(true);
    try {
      await createBaselineAction({
        projectId,
        name: newName.trim(),
        description: "",
        baselineType: newType,
      });
      setShowCreate(false);
      setNewName("");
      await refresh();
    } finally {
      setCreating(false);
    }
  };

  const handleSetActive = async (id: string) => {
    await setActiveBaselineAction(id, projectId);
    await refresh();
  };

  return (
    <div className="baseline-selector">
      <div className="baseline-selector-header">
        <h3 style={{ margin: 0, fontSize: "0.85rem", fontWeight: 600 }}>
          Schedule Versions
        </h3>
        <button
          className="btn btn-sm"
          onClick={() => setShowCreate(!showCreate)}
          style={{ fontSize: "0.75rem", padding: "2px 8px" }}
        >
          + Snapshot
        </button>
      </div>

      {showCreate && (
        <div className="baseline-create-form">
          <input
            type="text"
            placeholder="Baseline name..."
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="input-sm"
            style={{ flex: 1 }}
          />
          <select
            value={newType}
            onChange={(e) => setNewType(e.target.value as BaselineType)}
            className="input-sm"
          >
            <option value="ORIGINAL">Original Baseline</option>
            <option value="FORECAST">Current Forecast</option>
            <option value="REBASELINE">Re-baselined</option>
          </select>
          <button
            className="btn btn-sm btn-primary"
            onClick={handleCreate}
            disabled={creating || !newName.trim()}
          >
            {creating ? "..." : "Create"}
          </button>
        </div>
      )}

      <div className="baseline-groups">
        {(["ORIGINAL", "FORECAST", "REBASELINE"] as const).map((type) => {
          const items = grouped[type];
          if (items.length === 0) return null;
          return (
            <div key={type} className="baseline-group">
              <div
                className="baseline-group-label"
                style={{ borderLeftColor: TYPE_COLORS[type] }}
              >
                {TYPE_LABELS[type]} ({items.length})
              </div>
              {items.map((b) => (
                <div
                  key={b.id}
                  className={`baseline-item ${b.isActive ? "baseline-item-active" : ""}`}
                >
                  <div className="baseline-item-info">
                    <span className="baseline-item-name">{b.name}</span>
                    <span className="baseline-item-meta">
                      {b.activityCount ?? 0} activities &middot;{" "}
                      {new Date(b.createdAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}
                    </span>
                  </div>
                  <div className="baseline-item-actions">
                    {!b.isActive && (
                      <button
                        className="btn btn-xs"
                        onClick={() => handleSetActive(b.id)}
                        title="Set as active comparison baseline"
                      >
                        Activate
                      </button>
                    )}
                    {b.isActive && (
                      <span className="badge badge-active">Active</span>
                    )}
                    <input
                      type="radio"
                      name="compare-baseline"
                      checked={comparisonBaselineId === b.id}
                      onChange={() =>
                        setComparisonBaselineId(
                          comparisonBaselineId === b.id ? null : b.id
                        )
                      }
                      title="Compare against this baseline"
                    />
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>

      {baselines.length === 0 && (
        <div style={{ padding: "12px", color: "#888", fontSize: "0.8rem" }}>
          No baselines yet. Create a snapshot of the current schedule to track
          changes over time.
        </div>
      )}

      <style>{`
        .baseline-selector {
          background: var(--card-bg, #1a1a2e);
          border: 1px solid var(--border, #2a2a4a);
          border-radius: 8px;
          padding: 12px;
          margin-bottom: 16px;
        }
        .baseline-selector-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 8px;
        }
        .baseline-create-form {
          display: flex;
          gap: 6px;
          margin-bottom: 10px;
          align-items: center;
        }
        .baseline-create-form .input-sm {
          padding: 4px 8px;
          font-size: 0.8rem;
          background: var(--input-bg, #0f0f23);
          border: 1px solid var(--border, #2a2a4a);
          border-radius: 4px;
          color: inherit;
        }
        .baseline-groups {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .baseline-group-label {
          font-size: 0.7rem;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          color: #999;
          padding-left: 8px;
          border-left: 3px solid;
          margin-bottom: 4px;
        }
        .baseline-item {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 6px 8px;
          border-radius: 4px;
          font-size: 0.8rem;
          transition: background 0.15s;
        }
        .baseline-item:hover {
          background: rgba(255,255,255,0.03);
        }
        .baseline-item-active {
          background: rgba(59,130,246,0.08);
          border: 1px solid rgba(59,130,246,0.2);
        }
        .baseline-item-info {
          display: flex;
          flex-direction: column;
          gap: 1px;
        }
        .baseline-item-name {
          font-weight: 500;
        }
        .baseline-item-meta {
          font-size: 0.7rem;
          color: #888;
        }
        .baseline-item-actions {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .btn-xs {
          font-size: 0.7rem;
          padding: 1px 6px;
        }
        .badge-active {
          font-size: 0.65rem;
          background: rgba(59,130,246,0.15);
          color: #3b82f6;
          padding: 1px 6px;
          border-radius: 3px;
          font-weight: 600;
        }
      `}</style>
    </div>
  );
}
