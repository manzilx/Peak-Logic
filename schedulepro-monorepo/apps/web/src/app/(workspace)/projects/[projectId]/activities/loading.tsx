export default function ActivitiesLoading() {
  return (
    <>
      <div className="page-header">
        <div style={{ width: 120, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
      </div>

      {/* Filter bar skeleton */}
      <div style={{ display: "flex", gap: 12, marginBottom: 16 }}>
        {[120, 100, 160].map((w, i) => (
          <div key={i} style={{ width: w, height: 36, background: "#fff", border: "1px solid #e2e8f0", borderRadius: 8 }} />
        ))}
      </div>

      {/* Table skeleton */}
      <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, overflow: "hidden" }}>
        <div style={{ padding: "10px 16px", borderBottom: "2px solid #e2e8f0", display: "flex", gap: 16 }}>
          {[60, 180, 80, 60, 60, 80, 80].map((w, i) => (
            <div key={i} style={{ width: w, height: 10, background: "#f1f5f9", borderRadius: 3 }} />
          ))}
        </div>
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} style={{ padding: "12px 16px", borderBottom: "1px solid #f1f5f9", display: "flex", gap: 16 }}>
            {[60, 180, 80, 60, 60, 80, 80].map((w, j) => (
              <div key={j} style={{ width: w, height: 14, background: i % 2 === 0 ? "#f8fafc" : "#f1f5f9", borderRadius: 3 }} />
            ))}
          </div>
        ))}
      </div>
    </>
  );
}
