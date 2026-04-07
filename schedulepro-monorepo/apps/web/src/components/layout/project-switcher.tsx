"use client";

import { usePathname, useRouter } from "next/navigation";

interface ProjectSwitcherProps {
  currentProjectId: string;
  allProjects: Array<{ id: string; name: string }>;
}

export function ProjectSwitcher({ currentProjectId, allProjects }: ProjectSwitcherProps) {
  const pathname = usePathname();
  const router = useRouter();

  if (allProjects.length <= 1) return null;

  const subPage = pathname.replace(`/projects/${currentProjectId}/`, "").split("/")[0];

  const handleSwitch = (newProjectId: string) => {
    router.push(`/projects/${newProjectId}/${subPage}`);
  };

  return (
    <div style={{
      display: "flex",
      alignItems: "center",
      gap: 10,
      padding: "10px 0",
      marginBottom: 12,
    }}>
      <label style={{ fontSize: 13, fontWeight: 600, color: "#64748b", whiteSpace: "nowrap" }}>
        Project:
      </label>
      <select
        value={currentProjectId}
        onChange={(e) => handleSwitch(e.target.value)}
        style={{
          padding: "6px 12px",
          fontSize: 13,
          fontWeight: 600,
          background: "#fff",
          color: "#0f172a",
          border: "1px solid #e2e8f0",
          borderRadius: 8,
          cursor: "pointer",
          outline: "none",
          minWidth: 200,
        }}
      >
        {allProjects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </div>
  );
}
