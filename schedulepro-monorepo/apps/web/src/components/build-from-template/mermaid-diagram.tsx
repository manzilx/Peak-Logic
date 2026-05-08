"use client";

import { useEffect, useRef, useState } from "react";
import mermaid from "mermaid";

/**
 * Lightweight wrapper around the `mermaid` package that
 *   - renders the supplied diagram string into an SVG,
 *   - re-renders cleanly on prop change,
 *   - exposes click events on nodes so the parent wizard can
 *     deep-link into an activity for editing,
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
  /** Called with the node's mermaid id when a node is clicked. */
  onNodeClick?: (nodeId: string) => void;
  className?: string;
}

export function MermaidDiagram({
  source,
  id,
  emptyMessage,
  onNodeClick,
  className,
}: MermaidDiagramProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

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
        // mermaid.render returns the SVG string for an off-DOM diagram —
        // we set innerHTML directly instead of letting Mermaid mount
        // into a live element. This avoids id collisions when multiple
        // diagrams render concurrently.
        const { svg, bindFunctions } = await mermaid.render(
          `mermaid-${id}-${Math.random().toString(36).slice(2, 8)}`,
          source
        );
        if (cancelled) return;
        target.innerHTML = svg;
        // Wire up Mermaid's own event listeners (e.g. click directives).
        bindFunctions?.(target);
        setError(null);

        // Bind generic click listener to every node group. Mermaid
        // gives each node a class of `node` and an id we can read.
        if (onNodeClick) {
          target.querySelectorAll<SVGGElement>("g.node").forEach((node) => {
            node.style.cursor = "pointer";
            node.addEventListener("click", () => {
              const nodeId = node.id.replace(/^flowchart-/, "").split("-")[0];
              onNodeClick(nodeId);
            });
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
  }, [source, id, onNodeClick]);

  if (!source.trim()) {
    return (
      <div className={className} style={emptyStyle}>
        {emptyMessage ?? "Diagram will appear once you pick a template."}
      </div>
    );
  }

  if (error) {
    return (
      <div className={className} style={errorStyle}>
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
    <div ref={containerRef} className={className} style={containerStyle} />
  );
}

const containerStyle: React.CSSProperties = {
  width: "100%",
  overflow: "auto",
  padding: "12px",
  borderRadius: "8px",
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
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
