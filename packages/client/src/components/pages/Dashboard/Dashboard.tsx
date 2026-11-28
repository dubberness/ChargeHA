import { useEffect, useState } from "react";
import { Text } from "@radix-ui/themes";
import { useEnergyData } from "../../../hooks/useEnergyData.ts";
import { formatRelativeTime } from "../../../utils/Format.ts";
import { trpc } from "../../../trpc.ts";
import { EnergyWarnings, LiveFlow, TodaySummary } from "./EnergyOverview.tsx";
import { SafetyAlert } from "./SafetyAlert.tsx";
import { StatusBanner } from "./StatusBanner.tsx";
import { VehicleList } from "./VehicleList.tsx";
import { SolarForecastCard } from "./SolarForecastCard.tsx";
import styles from "./Dashboard.module.css";

interface DashboardProps {
  onNavigateSettings?: () => void;
}

export function Dashboard({ onNavigateSettings }: DashboardProps) {
  const { data: energyData } = useEnergyData();
  const lastUpdated = energyData?.lastUpdated ?? null;
  const sourceUpdatedAt = energyData?.realtime.sourceUpdatedAt ?? null;
  // Only worth surfacing when the backend's collection time meaningfully lags
  // the fetch — local plugins omit it and a healthy cloud lag stays quiet.
  const measuredLagsMs = lastUpdated && sourceUpdatedAt
    ? lastUpdated.getTime() - new Date(sourceUpdatedAt).getTime()
    : 0;
  const measured = measuredLagsMs > 90_000
    ? formatRelativeTime(new Date(sourceUpdatedAt as string))
    : null;

  // Re-render every 10s to keep relative time fresh when SSE stops
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1_000);
    return () => clearInterval(id);
  }, []);

  // Collect plugin warnings (e.g. proxy unreachable) for display
  const { data: pluginWarnings } = trpc.health.pluginWarnings.useQuery();

  return (
    <div className={styles.dashboard}>
      <SafetyAlert onNavigateSettings={onNavigateSettings} />

      <EnergyWarnings pluginWarnings={pluginWarnings ?? []} />

      <StatusBanner />

      {/* The live picture beside the thing it controls; stacked on a phone. */}
      <div className={styles.live}>
        <LiveFlow />
        <VehicleList onNavigateSettings={onNavigateSettings} />
      </div>

      <TodaySummary />

      <SolarForecastCard />

      {lastUpdated && (
        <Text size="1" color="gray" className={styles.lastUpdated}>
          Updated {formatRelativeTime(lastUpdated)}
          {measured && ` · measured ${measured}`}
        </Text>
      )}
    </div>
  );
}
