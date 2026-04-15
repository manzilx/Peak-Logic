export default function SettingsLoading() {
  return (
    <>
      <div className="page-header">
        <div style={{ width: 160, height: 28, background: "#e2e8f0", borderRadius: 6 }} />
        <div style={{ width: 220, height: 14, background: "#f1f5f9", borderRadius: 4 }} />
      </div>

      <div style={{ padding: "0 24px 24px" }}>
        <div className="card" style={{ maxWidth: 640, padding: "1rem" }}>
          <div style={{ width: 140, height: 18, background: "#e2e8f0", borderRadius: 4, marginBottom: 16 }} />
          <div style={{ display: "flex", gap: 6, marginBottom: 20 }}>
            {[1, 2, 3, 4, 5, 6, 7].map((i) => (
              <div key={i} style={{ width: 52, height: 52, borderRadius: 10, background: "#f1f5f9" }} />
            ))}
          </div>
          <div style={{ width: 100, height: 36, background: "#f1f5f9", borderRadius: 8, marginBottom: 20 }} />
          <div style={{ width: 140, height: 40, background: "#e2e8f0", borderRadius: 8 }} />
        </div>
      </div>
    </>
  );
}
