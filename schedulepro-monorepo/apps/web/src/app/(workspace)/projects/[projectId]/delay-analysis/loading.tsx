export default function DelayAnalysisLoading() {
  return (
    <>
      <div className="page-header">
        <div style={{ width: 160, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
      </div>

      {/* Delay cards skeleton */}
      <div style={{ display: "grid", gap: 12 }}>
        {[1, 2, 3].map((i) => (
          <div key={i} className="delay-card" style={{ border: "1px solid #e2e8f0", borderRadius: 12, background: "#fff", padding: "1rem" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>
              <div style={{ width: 200, height: 16, background: "#e2e8f0", borderRadius: 4 }} />
              <div style={{ width: 60, height: 24, background: "#f1f5f9", borderRadius: 6 }} />
            </div>
            <div style={{ display: "flex", gap: 16 }}>
              {[100, 80, 120].map((w, j) => (
                <div key={j} style={{ width: w, height: 12, background: "#f1f5f9", borderRadius: 3 }} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
