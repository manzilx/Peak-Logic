export default function ResourcesLoading() {
  return (
    <>
      <div className="page-header">
        <div style={{ width: 120, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, marginBottom: 20 }}>
        {[1, 2, 3].map((i) => (
          <div key={i} style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, padding: "14px 18px" }}>
            <div style={{ width: 80, height: 10, background: "#f1f5f9", borderRadius: 4, marginBottom: 8 }} />
            <div style={{ width: 48, height: 24, background: "#e2e8f0", borderRadius: 4 }} />
          </div>
        ))}
      </div>

      <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, height: 300 }}>
        <div style={{ padding: 20, display: "grid", gap: 14 }}>
          {[1, 2, 3, 4].map((i) => (
            <div key={i} style={{ height: 16, background: "#f1f5f9", borderRadius: 4, width: `${95 - i * 10}%` }} />
          ))}
        </div>
      </div>
    </>
  );
}
