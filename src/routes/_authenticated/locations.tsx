import { createFileRoute } from "@tanstack/react-router";

import { MapPin, Trash2 } from "lucide-react";

import { LocationNameLink } from "@/components/location-name-link";

import { toast } from "sonner";
import { Button } from "@/components/ui/button";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PageHeader } from "@/components/page-header";
import { TierChip } from "@/components/operator-score";

import {
  useTrackedLocations,
  useUpdateTrackedLocation,
  useDeleteTrackedLocation,
  type TrackedLocation,
} from "@/lib/db-queries";

export const Route = createFileRoute("/_authenticated/locations")({
  head: () => ({ meta: [{ title: "Tracked Locations — InstaScanner" }] }),
  component: LocationsPage,
});

type Tier = "S" | "A" | "B" | "C";
const TIERS: Tier[] = ["S", "A", "B", "C"];
const TIER_LABEL: Record<Tier, string> = {
  S: "S — Mission Critical",
  A: "A — High Priority",
  B: "B — Normal",
  C: "C — Low Priority",
};

function timeAgo(iso: string | null) {
  if (!iso) return "—";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function LocationsPage() {
  const { data: rows = [], isLoading } = useTrackedLocations();

  const updateLocation = useUpdateTrackedLocation();
  const deleteLocation = useDeleteTrackedLocation();

  return (
    <div className="p-6 md:p-8 space-y-6">
      <PageHeader
        eyebrow="Location archive"
        title="Tracked Locations"
        description={
          rows.length +
          " saved locations. IG Public Data has no location feed. Archived data is preserved."
        }
        status={{ label: "Paused", tone: "muted", live: false }}
      />

      <div className="rounded-xl border border-border bg-card soft-shadow overflow-hidden">
        {isLoading ? (
          <div className="p-8 text-center text-sm text-muted-foreground">Loading locations…</div>
        ) : rows.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <MapPin className="h-6 w-6 mx-auto text-muted-foreground" />
            <div className="text-sm font-medium">No locations tracked yet</div>
            <div className="text-xs text-muted-foreground">Location scanning is paused.</div>
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Location</TableHead>
                <TableHead>Tier</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Last scan</TableHead>
                <TableHead>Next scan</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((loc) => (
                <TableRow key={loc.id}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <MapPin className="h-4 w-4 text-muted-foreground" />
                      <div>
                        <LocationNameLink locationId={loc.location_id} name={loc.name} />
                        <div className="text-xs text-muted-foreground font-mono">
                          {loc.location_id}
                        </div>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Select
                      value={loc.tier}
                      onValueChange={(v) =>
                        updateLocation.mutate({ id: loc.id, patch: { tier: v } })
                      }
                    >
                      <SelectTrigger className="w-28 h-8">
                        <TierChip tier={loc.tier as Tier} />
                      </SelectTrigger>
                      <SelectContent>
                        {TIERS.map((t) => (
                          <SelectItem key={t} value={t}>
                            {TIER_LABEL[t]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell>Paused</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {timeAgo(loc.last_scan_at)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">Paused</TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center gap-1 justify-end">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 w-8 p-0"
                        onClick={() => {
                          if (confirm(`Stop tracking "${loc.name}"?`)) {
                            deleteLocation.mutate(loc.id, {
                              onSuccess: () => toast(`Removed "${loc.name}"`),
                            });
                          }
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
    </div>
  );
}
