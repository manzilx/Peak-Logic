export default function ProjectLoading() {
  return (
    <div style={{ padding: "0 0" }}>
      {/* Page header skeleton */}
      <div className="page-header">
        <div style={{ width: 180, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
      </div>

      {/* Content skeleton */}
      <div style={{ display: "grid", gap: 16 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12 }}>
          {[1, 2, 3, 4].map((i) => (
            <div key={i} style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, padding: "14px 18px" }}>
              <div style={{ width: 80, height: 10, background: "#f1f5f9", borderRadius: 4, marginBottom: 8 }} />
              <div style={{ width: 48, height: 24, background: "#e2e8f0", borderRadius: 4 }} />
            </div>
          ))}
        </div>
        <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, height: 300 }}>
          <div style={{ padding: "14px 20px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ width: 120, height: 14, background: "#e2e8f0", borderRadius: 4 }} />
          </div>
          <div style={{ padding: 20, display: "grid", gap: 12 }}>
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} style={{ height: 16, background: "#f1f5f9", borderRadius: 4, width: `${90 - i * 8}%` }} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
