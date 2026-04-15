export default function GanttLoading() {
  return (
    <>
      <div className="page-header">
        <div style={{ width: 140, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
      </div>

      {/* Gantt skeleton — table + bars */}
      <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, overflow: "hidden", display: "grid", gridTemplateColumns: "280px 1fr", height: "calc(100vh - 200px)" }}>
        {/* Left: activity list */}
        <div style={{ borderRight: "1px solid #e2e8f0", padding: 12, display: "grid", gap: 8, alignContent: "start" }}>
          {Array.from({ length: 15 }, (_, i) => (
            <div key={i} style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <div style={{ width: 40, height: 12, background: "#f1f5f9", borderRadius: 3 }} />
              <div style={{ width: 120 + (i % 3) * 30, height: 12, background: "#e2e8f0", borderRadius: 3 }} />
            </div>
          ))}
        </div>
        {/* Right: timeline bars */}
        <div style={{ padding: 12, display: "grid", gap: 8, alignContent: "start" }}>
          {Array.from({ length: 15 }, (_, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center" }}>
              <div style={{ marginLeft: `${(i * 37) % 200 + 20}px`, width: `${80 + (i * 23) % 160}px`, height: 14, background: i % 4 === 0 ? "#fecaca" : "#dbeafe", borderRadius: 3 }} />
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
