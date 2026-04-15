export default function WhatIfLoading() {
  return (
    <>
      <div className="page-header">
        <div style={{ width: 180, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
        {/* Scenario panel skeleton */}
        <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, padding: 16 }}>
          <div style={{ width: 140, height: 16, background: "#e2e8f0", borderRadius: 4, marginBottom: 16 }} />
          <div style={{ display: "grid", gap: 10 }}>
            {[1, 2, 3].map((i) => (
              <div key={i} style={{ height: 48, background: "#f8fafc", borderRadius: 8, border: "1px solid #f1f5f9" }} />
            ))}
          </div>
        </div>
        {/* Results skeleton */}
        <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, padding: 16 }}>
          <div style={{ width: 100, height: 16, background: "#e2e8f0", borderRadius: 4, marginBottom: 16 }} />
          <div style={{ height: 200, background: "#f8fafc", borderRadius: 8 }} />
        </div>
      </div>
    </>
  );
}
