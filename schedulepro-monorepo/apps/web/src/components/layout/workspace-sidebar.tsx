"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

interface WorkspaceSidebarProps {
  projectId: string;
  projectName: string;
}

export function WorkspaceSidebar({
  projectId,
  projectName,
}: WorkspaceSidebarProps) {
  const pathname = usePathname();

  const base = `/projects/${projectId}`;
  const isActive = (href: string) => pathname === href;
  const linkClass = (href: string) =>
    `sidebar-link${isActive(href) ? " sidebar-link-active" : ""}`;

  return (
    <nav className="workspace-sidebar">
      {/* ── Header ── */}
      <div className="sidebar-header">
        <Link href="/">
          <h2>Peak Logic</h2>
        </Link>
        <p style={{ fontSize: "0.6rem", color: "#64748b", marginTop: "4px" }}>concept by Manzil</p>
        <p>{projectName}</p>
      </div>

      <div className="sidebar-section">Dashboard</div>
      <Link href={`${base}/dashboard`} className={linkClass(`${base}/dashboard`)}>
        Overview
      </Link>

      <div className="sidebar-section">Build</div>
      <Link href={`${base}/generate`} className={linkClass(`${base}/generate`)}>
        Generate with AI
      </Link>
      <Link
        href={`${base}/build-from-scratch`}
        className={linkClass(`${base}/build-from-scratch`)}
      >
        Build from Scratch
      </Link>
      <Link href={`${base}/whiteboard`} className={linkClass(`${base}/whiteboard`)}>
        Whiteboard
      </Link>

      <div className="sidebar-section">Monitor</div>
      <Link href={`${base}/activities`} className={linkClass(`${base}/activities`)}>
        Activities &amp; WBS
      </Link>
      <Link href={`${base}/gantt`} className={linkClass(`${base}/gantt`)}>
        Gantt
      </Link>
      <Link href={`${base}/resources`} className={linkClass(`${base}/resources`)}>
        Resources
      </Link>

      <div className="sidebar-section">Analysis</div>
      <Link href={`${base}/delay-analysis`} className={linkClass(`${base}/delay-analysis`)}>
        Delay Analysis
      </Link>
      <Link href={`${base}/resource-leveling`} className={linkClass(`${base}/resource-leveling`)}>
        Resource Leveling
      </Link>
      <Link href={`${base}/what-if`} className={linkClass(`${base}/what-if`)}>
        What-If Scenario
      </Link>
      <Link href={`${base}/optioneering`} className={linkClass(`${base}/optioneering`)}>
        AI Optioneering
      </Link>

      <div className="sidebar-section">Data</div>
      <Link href={`${base}/imports`} className={linkClass(`${base}/imports`)}>
        Imports
      </Link>
      <Link href={`${base}/exports`} className={linkClass(`${base}/exports`)}>
        Exports
      </Link>
      <Link href={`${base}/compute`} className={linkClass(`${base}/compute`)}>
        Compute Jobs
      </Link>

      <div className="sidebar-section">Settings</div>
      <Link href={`${base}/settings`} className={linkClass(`${base}/settings`)}>
        Project Settings
      </Link>
    </nav>
  );
}
