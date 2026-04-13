import { getApiClient, getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { CalendarSettings } from "../../../../../components/settings/calendar-settings";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function SettingsPage({ params }: Props) {
  const { projectId } = await params;
  const api = getApiClient();
  const apiBaseUrl = getBrowserApiBaseUrl();

  // Load existing calendar (if any)
  let calendar: {
    id: string;
    name: string;
    workDays: number;
    hoursPerDay: number;
    isDefault: boolean;
  } | null = null;

  try {
    const calendars = await api.listCalendars(projectId);
    if (calendars.length > 0) {
      const chosen = calendars.find((c) => c.isDefault) ?? calendars[0];
      calendar = {
        id: chosen.id,
        name: chosen.name,
        workDays: chosen.workDays,
        hoursPerDay: chosen.hoursPerDay,
        isDefault: chosen.isDefault,
      };
    }
  } catch {
    // Non-fatal — settings page still renders with defaults
  }

  return (
    <>
      <div className="page-header">
        <h1>Project Settings</h1>
        <span className="muted">Manage project configuration</span>
      </div>

      <div style={{ padding: "0 24px 24px" }}>
        <CalendarSettings
          projectId={projectId}
          apiBaseUrl={apiBaseUrl}
          calendar={calendar}
        />
      </div>
    </>
  );
}
