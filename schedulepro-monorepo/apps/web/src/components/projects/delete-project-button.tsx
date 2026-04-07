"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { deleteProjectAction } from "../../app/actions";

export function DeleteProjectButton({
  projectId,
  projectName,
}: {
  projectId: string;
  projectName: string;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await deleteProjectAction(projectId);
      router.refresh();
    } catch (e) {
      alert(`Failed to delete: ${e instanceof Error ? e.message : "Unknown error"}`);
    } finally {
      setDeleting(false);
      setConfirming(false);
    }
  };

  if (confirming) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontSize: "0.78rem", color: "#dc2626", fontWeight: 600 }}>
          Delete &ldquo;{projectName}&rdquo; and all its data?
        </span>
        <button
          onClick={handleDelete}
          disabled={deleting}
          style={{
            padding: "0.3rem 0.7rem",
            background: "#dc2626",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            fontSize: "0.8rem",
            fontWeight: 700,
            cursor: deleting ? "not-allowed" : "pointer",
            opacity: deleting ? 0.6 : 1,
          }}
        >
          {deleting ? "Deleting..." : "Yes, Delete"}
        </button>
        <button
          onClick={() => setConfirming(false)}
          disabled={deleting}
          style={{
            padding: "0.3rem 0.7rem",
            background: "#e2e8f0",
            color: "#475569",
            border: "none",
            borderRadius: 6,
            fontSize: "0.8rem",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={() => setConfirming(true)}
      style={{
        padding: "0.3rem 0.7rem",
        background: "transparent",
        color: "#dc2626",
        border: "1px solid #fca5a5",
        borderRadius: 6,
        fontSize: "0.8rem",
        fontWeight: 600,
        cursor: "pointer",
      }}
    >
      Delete
    </button>
  );
}
