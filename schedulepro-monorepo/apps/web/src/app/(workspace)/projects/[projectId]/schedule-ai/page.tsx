import { redirect } from "next/navigation";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function ScheduleAIPage({ params }: Props) {
  const { projectId } = await params;
  redirect(`/projects/${projectId}/whiteboard`);
}
