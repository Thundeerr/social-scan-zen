import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/page-header";
import { cn } from "@/lib/utils";
import { SCAN_INTERVAL_OPTIONS, scanIntervalSchema, useScanInterval } from "@/lib/scan-interval";
import { testProviderFn } from "@/lib/provider-test.functions";

export const Route = createFileRoute("/_authenticated/settings")({
  head: () => ({ meta: [{ title: "Settings — InstaScanner" }] }),
  component: SettingsPage,
});

function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 py-5 first:pt-0 last:pb-0 border-b border-border last:border-0">
      <div className="max-w-lg">
        <div className="text-sm font-medium">{title}</div>
        <div className="text-xs text-muted-foreground mt-0.5">{description}</div>
      </div>
      <div className="sm:min-w-[220px] sm:flex sm:justify-end">{children}</div>
    </div>
  );
}

function SettingsPage() {
  const [interval, setIntervalValue] = useScanInterval();
  const [desktopNotif, setDesktopNotif] = useState(false);
  const [newOnly, setNewOnly] = useState(true);

  const handleIntervalChange = (next: string) => {
    const parsed = scanIntervalSchema.safeParse(next);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Unsupported scan interval");
      return;
    }
    setIntervalValue(parsed.data);
  };

  return (
    <div className="p-6 md:p-8 space-y-6">
      <PageHeader
        eyebrow="Operator preferences"
        eyebrowTone="muted"
        eyebrowDot={false}
        title="Settings"
        description="Configure scanner behavior, notifications, and appearance."
      />

      <div className="max-w-3xl space-y-6">
        <section className="soft-shadow rounded-xl border border-border bg-card p-6">
          <h2 className="text-sm font-semibold mb-1">Scanner</h2>
          <p className="text-xs text-muted-foreground mb-4">Set how often accounts are polled.</p>
          <div className="divide-y divide-border">
            <SettingRow
              title="API Provider"
              description="Backend service used to fetch Instagram data."
            >
              <strong className="text-sm">IG Public Data</strong>
            </SettingRow>
            <SettingRow
              title="Scan Interval"
              description="How frequently the scanner cycles through all tracked accounts."
            >
              <Select value={interval} onValueChange={handleIntervalChange}>
                <SelectTrigger className="w-full sm:w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SCAN_INTERVAL_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          </div>
        </section>

        <section className="soft-shadow rounded-xl border border-border bg-card p-6">
          <h2 className="text-sm font-semibold mb-1">Notifications</h2>
          <p className="text-xs text-muted-foreground mb-4">
            Choose how you're alerted when new assets are detected.
          </p>
          <div className="divide-y divide-border">
            <SettingRow
              title="Telegram bot"
              description="Manage Telegram delivery from the dedicated Telegram section."
            >
              <Button asChild variant="outline" size="sm" className="h-9 gap-1.5">
                <Link to="/telegram">
                  <Send className="h-3.5 w-3.5" />
                  Open Telegram
                </Link>
              </Button>
            </SettingRow>
            <SettingRow
              title="Desktop notifications"
              description="Show a native notification when scans complete."
            >
              <Switch checked={desktopNotif} onCheckedChange={setDesktopNotif} />
            </SettingRow>
            <SettingRow
              title="New assets only"
              description="Suppress notifications for empty scans."
            >
              <Switch checked={newOnly} onCheckedChange={setNewOnly} />
            </SettingRow>
          </div>
        </section>

        <ProviderTest />

        <section className="soft-shadow rounded-xl border border-border bg-card p-6">
          <h2 className="text-sm font-semibold mb-1">Appearance</h2>
          <p className="text-xs text-muted-foreground mb-4">
            InstaScanner is designed for extended late-night review sessions.
          </p>
          <div className="divide-y divide-border">
            <SettingRow title="Dark Mode" description="Dark mode is enforced by design.">
              <div className="flex items-center gap-2">
                <Label className="text-xs text-muted-foreground">Locked on</Label>
                <Switch checked disabled />
              </div>
            </SettingRow>
          </div>
        </section>
      </div>
    </div>
  );
}

function ProviderTest() {
  const test = useServerFn(testProviderFn);
  const [username, setUsername] = useState("natgeo");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<string[]>([]);
  return (
    <section className="soft-shadow rounded-xl border border-border bg-card p-6 space-y-3">
      <h2 className="text-sm font-semibold">IG Public Data diagnostics</h2>
      <p className="text-xs text-muted-foreground">
        Location scans paused. Test a public profile, monitoring, discovery and recent media without
        adding accounts or sending alerts. Uses up to 7 provider requests.
      </p>
      <div className="flex gap-2">
        <Input
          aria-label="Public Instagram username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <Button
          disabled={pending}
          onClick={async () => {
            setPending(true);
            setResult([]);
            try {
              setResult(await test({ data: { username } }));
            } catch {
              setResult(["Provider check failed. Check access and request budget."]);
            } finally {
              setPending(false);
            }
          }}
        >
          {pending ? "Checking…" : "Test IG Public Data"}
        </Button>
      </div>
      <div role="status" className="text-sm">
        {result.map((r) => (
          <p key={r}>{r}</p>
        ))}
      </div>
    </section>
  );
}
