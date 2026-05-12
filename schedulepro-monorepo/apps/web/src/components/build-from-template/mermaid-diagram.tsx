"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import mermaid from "mermaid";

/**
 * Lightweight wrapper around the `mermaid` package that
 *   - renders the supplied diagram string into an SVG,
 *   - re-renders cleanly on prop change,
 *   - exposes click events on nodes so the parent wizard can
 *     deep-link into an activity for editing,
 *   - has a built-in fullscreen / expand mode that opens the same
 *     diagram in a near-full-viewport overlay for proper inspection
 *     (the inline pane is always too small for an EPC schedule with
 *     100+ activities),
 *   - falls back to a code-block view when Mermaid throws (e.g.
 *     malformed diagram) so the page never breaks.
 *
 * Mermaid is loaded lazily on the client only — it's a hefty bundle
 * and we don't need it on the marketing/dashboard pages.
 */
let initialised = false;

function ensureInit() {
  if (initialised) return;
  mermaid.initialize({
    startOnLoad: false,
    theme: "default",
    flowchart: { useMaxWidth: true, htmlLabels: true, curve: "basis" },
    securityLevel: "loose",
  });
  initialised = true;
}

interface MermaidDiagramProps {
  /** Diagram source. Re-rendered whenever this changes. */
  source: string;
  /** Stable id; needed by Mermaid's internal cache. */
  id: string;
  /** Optional fallback for empty source. */
  emptyMessage?: string;
  /**
   * Called when the user clicks a node. Receives the activity / package
   * code (the part before the first "-" or the whole label).
   */
  onNodeClick?: (nodeId: string) => void;
  /** When true, an "expand" button overlays the top-right corner. */
  expandable?: boolean;
  /** Title shown in the fullscreen overlay header. */
  title?: string;
  className?: string;
}

export function MermaidDiagram({
  source,
  id,
  emptyMessage,
  onNodeClick,
  expandable = true,
  title,
  className,
}: MermaidDiagramProps) {
  const [expanded, setExpanded] = useState(false);

  // Close on Escape when expanded.
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  return (
    <>
      <div style={wrapperStyle} className={className}>
        {expandable && source.trim() && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            style={expandBtnStyle}
            title="Open fullscreen"
            aria-label="Open fullscreen"
          >
            ⤢
          </button>
        )}
        <MermaidRenderer
          source={source}
          id={`${id}-inline`}
          emptyMessage={emptyMessage}
          onNodeClick={onNodeClick}
        />
      </div>

      {expanded && (
        <div
          style={overlayBackdropStyle}
          onClick={(e) => {
            if (e.target === e.currentTarget) setExpanded(false);
          }}
        >
          <div style={overlayPanelStyle}>
            <header style={overlayHeaderStyle}>
              <strong>{title ?? "Diagram"}</strong>
              <button
                type="button"
                onClick={() => setExpanded(false)}
                style={closeBtnStyle}
                aria-label="Close fullscreen"
              >
                ×
              </button>
            </header>
            <div style={overlayBodyStyle}>
              <MermaidRenderer
                source={source}
                id={`${id}-fullscreen`}
                emptyMessage={emptyMessage}
                onNodeClick={(code) => {
                  setExpanded(false);
                  onNodeClick?.(code);
                }}
                fullscreen
              />
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * Inner renderer — separated so the inline pane and fullscreen
 * overlay can share the rendering logic but live in two different
 * containers (the overlay needs flex sizing, the inline pane
 * doesn't).
 */
function MermaidRenderer({
  source,
  id,
  emptyMessage,
  onNodeClick,
  fullscreen,
}: {
  source: string;
  id: string;
  emptyMessage?: string;
  onNodeClick?: (nodeId: string) => void;
  fullscreen?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  const handleClick = useCallback(
    (raw: string) => {
      // Mermaid prefixes node ids like "flowchart-EM-PRE-01-3". We
      // strip the prefix and the trailing numeric suffix to recover
      // the user-facing activity code.
      let code = raw.replace(/^flowchart-/, "");
      code = code.replace(/-\d+$/, "");
      onNodeClick?.(code);
    },
    [onNodeClick]
  );

  useEffect(() => {
    ensureInit();
    let cancelled = false;
    const target = containerRef.current;
    if (!target) return;
    if (!source.trim()) {
      target.innerHTML = "";
      setError(null);
      return;
    }

    (async () => {
      try {
        const { svg, bindFunctions } = await mermaid.render(
          `mermaid-${id}-${Math.random().toString(36).slice(2, 8)}`,
          source
        );
        if (cancelled) return;
        target.innerHTML = svg;
        bindFunctions?.(target);
        setError(null);

        // In fullscreen mode, let the SVG fill the panel so the
        // browser zooms it up rather than rendering at its natural
        // ~600px width.
        if (fullscreen) {
          const svgEl = target.querySelector("svg");
          if (svgEl) {
            svgEl.setAttribute("width", "100%");
            svgEl.setAttribute("height", "100%");
            svgEl.style.maxWidth = "none";
            svgEl.style.maxHeight = "none";
          }
        }

        if (onNodeClick) {
          target.querySelectorAll<SVGGElement>("g.node").forEach((node) => {
            node.style.cursor = "pointer";
            node.addEventListener("click", () => handleClick(node.id));
          });
        }
      } catch (err) {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        target.innerHTML = "";
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [source, id, onNodeClick, handleClick, fullscreen]);

  if (!source.trim()) {
    return (
      <div style={emptyStyle}>
        {emptyMessage ?? "Diagram will appear once you pick a template."}
      </div>
    );
  }

  if (error) {
    return (
      <div style={errorStyle}>
        <strong>Could not render diagram</strong>
        <pre style={preStyle}>{error}</pre>
        <details>
          <summary>Show source</summary>
          <pre style={preStyle}>{source}</pre>
        </details>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      style={fullscreen ? containerFullscreenStyle : containerStyle}
    />
  );
}

// ── Styles ─────────────────────────────────────────────────

const wrapperStyle: React.CSSProperties = {
  position: "relative",
  width: "100%",
};

const expandBtnStyle: React.CSSProperties = {
  position: "absolute",
  top: 8,
  right: 8,
  zIndex: 2,
  width: 28,
  height: 28,
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: 14,
  fontWeight: 700,
  cursor: "pointer",
  boxShadow: "0 1px 4px rgba(15, 23, 42, 0.08)",
};

const containerStyle: React.CSSProperties = {
  width: "100%",
  overflow: "auto",
  padding: "12px",
  borderRadius: "8px",
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
};

const containerFullscreenStyle: React.CSSProperties = {
  width: "100%",
  height: "100%",
  overflow: "auto",
  padding: "16px",
  background: "#ffffff",
};

const emptyStyle: React.CSSProperties = {
  ...containerStyle,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  minHeight: "240px",
  color: "#64748b",
  fontSize: "0.875rem",
};

const errorStyle: React.CSSProperties = {
  ...containerStyle,
  background: "#fef2f2",
  border: "1px solid #fecaca",
  color: "#991b1b",
};

const preStyle: React.CSSProperties = {
  whiteSpace: "pre-wrap",
  fontSize: "0.75rem",
  marginTop: "8px",
};

const overlayBackdropStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(15, 23, 42, 0.55)",
  zIndex: 1000,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "20px",
};

const overlayPanelStyle: React.CSSProperties = {
  width: "min(96vw, 1600px)",
  height: "min(94vh, 1000px)",
  background: "#ffffff",
  borderRadius: 12,
  boxShadow: "0 24px 64px rgba(15, 23, 42, 0.4)",
  display: "flex",
  flexDirection: "column",
};

const overlayHeaderStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "12px 16px",
  borderBottom: "1px solid #e2e8f0",
};

const overlayBodyStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: "flex",
};

const closeBtnStyle: React.CSSProperties = {
  width: 32,
  height: 32,
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  fontSize: 20,
  cursor: "pointer",
};
