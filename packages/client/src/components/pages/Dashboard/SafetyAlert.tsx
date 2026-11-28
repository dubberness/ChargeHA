import { useMemo } from "react";
import { AlertTriangle } from "lucide-react";
import { Button, Card, Text } from "@radix-ui/themes";
import { useToast } from "../../../hooks/useToast.tsx";
import { trpc } from "../../../trpc.ts";

interface SystemAlert {
  message: string;
  timestamp: string;
  vehicleId: string;
  vehicleName: string;
}

interface SafetyAlertProps {
  onNavigateSettings?: () => void;
}

// The red banner the safety cut-out leaves until it is dismissed or charging
// is turned back on.
export function SafetyAlert({ onNavigateSettings }: SafetyAlertProps) {
  const { addToast } = useToast();
  const utils = trpc.useUtils();

  // Derive system alert from config query
  const { data: systemAlertRaw } = trpc.config.systemAlert.useQuery(
    undefined,
    { refetchInterval: 30_000 },
  );

  const systemAlert = useMemo((): SystemAlert | null => {
    if (!systemAlertRaw) return null;
    try {
      return JSON.parse(systemAlertRaw);
    } catch {
      return null;
    }
  }, [systemAlertRaw]);

  const dismissAlertMutation = trpc.config.dismissSystemAlert.useMutation({
    onSuccess: () => {
      utils.config.systemAlert.invalidate();
    },
    onError: (err) => {
      addToast(
        err instanceof Error ? err.message : "Failed to dismiss alert",
        "error",
      );
    },
  });

  if (!systemAlert) return null;
  return (
    <Card style={{ borderLeft: "3px solid var(--red-9)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <AlertTriangle
          size={20}
          style={{ color: "var(--red-9)", flexShrink: 0 }}
        />
        <div style={{ flex: 1 }}>
          <Text size="2" weight="bold" style={{ display: "block" }}>
            Safety Alert
          </Text>
          <Text size="2" color="gray">
            {systemAlert.message}
          </Text>
        </div>
        {onNavigateSettings && (
          <Button
            variant="soft"
            color="gray"
            size="2"
            onClick={onNavigateSettings}
          >
            Open Settings
          </Button>
        )}
        <Button
          variant="soft"
          color="red"
          size="2"
          onClick={() => dismissAlertMutation.mutate()}
        >
          Dismiss
        </Button>
      </div>
    </Card>
  );
}
