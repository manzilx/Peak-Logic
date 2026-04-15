export default function DashboardLoading() {
  return (
    <>
      <div className="page-header">
        <div style={{ width: 140, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
      </div>

      {/* Summary cards skeleton */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12, marginBottom: 20 }}>
        {[1, 2, 3, 4].map((i) => (
          <div key={i} style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, padding: "14px 18px" }}>
            <div style={{ width: 90, height: 10, background: "#f1f5f9", borderRadius: 4, marginBottom: 8 }} />
            <div style={{ width: 48, height: 24, background: "#e2e8f0", borderRadius: 4 }} />
          </div>
        ))}
      </div>

      {/* Table skeleton */}
      <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, overflow: "hidden", marginBottom: 20 }}>
        <div style={{ padding: "14px 20px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
          <div style={{ width: 100, height: 14, background: "#e2e8f0", borderRadius: 4 }} />
        </div>
        <div style={{ padding: 16, display: "grid", gap: 14 }}>
          {[1, 2, 3].map((i) => (
            <div key={i} style={{ display: "flex", gap: 16, alignItems: "center" }}>
              <div style={{ width: 160, height: 14, background: "#f1f5f9", borderRadius: 4 }} />
              <div style={{ width: 60, height: 14, background: "#f1f5f9", borderRadius: 4 }} />
              <div style={{ flex: 1, height: 8, background: "#f1f5f9", borderRadius: 4 }} />
              <div style={{ width: 40, height: 14, background: "#f1f5f9", borderRadius: 4 }} />
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
