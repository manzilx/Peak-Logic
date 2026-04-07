import type { ReactNode } from "react";

export function AppShell(props: { children: ReactNode; title: string }) {
  return (
    <main className="shell">
      <div className="shell-header">
        <p className="eyebrow">Peak Logic</p>
        <p style={{ fontSize: "0.7rem", color: "#94a3b8", marginTop: "-0.25rem", letterSpacing: "0.02em" }}>concept by Manzil</p>
        <h1>{props.title}</h1>
      </div>
      {props.children}
    </main>
  );
}
