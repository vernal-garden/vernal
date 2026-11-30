import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../lib/api';
import { currentSeason as zoneSeason } from '../lib/guideDates';
import { useTimeZone } from '../lib/timeZone';

interface GardenSeasonsResponse {
  currentSeason: number;
  nextSeason: number;
  layoutSeasons: number[];
}

// Seasons with a canvas layout for a garden (GET /api/gardens/:id/seasons).
// earlierSeasons is layoutSeasons before the current season, newest first.
export function useGardenSeasons(gardenId: string | null) {
  // The server's seasons once loaded; until then (or with no garden) the season
  // in the user's time zone, which follows a zone change.
  const timeZone = useTimeZone();
  const [serverCurrent, setServerCurrent] = useState<number | null>(null);
  const [serverNext, setServerNext] = useState<number | null>(null);
  const currentSeason = serverCurrent ?? zoneSeason();
  const nextSeason = serverNext ?? zoneSeason() + 1;
  const [layoutSeasons, setLayoutSeasons] = useState<number[]>([]);
  // Garden id the current seasons belong to (set once a fetch resolves, even
  // on failure), so callers can wait for this garden's answer before acting.
  const [loadedGardenId, setLoadedGardenId] = useState<string | null>(null);
  // Latest request wins, so a garden switch mid-fetch can't apply stale seasons.
  const requestRef = useRef(0);

  const refetch = useCallback(async () => {
    if (!gardenId) return;
    const req = ++requestRef.current;
    try {
      const res = await api.get<GardenSeasonsResponse>(`/api/gardens/${gardenId}/seasons`);
      if (req !== requestRef.current || !res) return;
      setServerCurrent(res.currentSeason);
      setServerNext(res.nextSeason);
      setLayoutSeasons(res.layoutSeasons);
      setLoadedGardenId(gardenId);
    } catch {
      if (req !== requestRef.current) return;
      // Overlay is optional: on failure there are simply no earlier seasons.
      setLayoutSeasons([]);
      setLoadedGardenId(gardenId);
    }
  }, [gardenId]);

  useEffect(() => {
    setLayoutSeasons([]);
    setLoadedGardenId(null);
    if (!gardenId) { requestRef.current += 1; return; }
    refetch();
  }, [gardenId, refetch]);

  // When the first sync (or a settings change) moves the zone, the server's
  // seasons are fetched again in place: what is shown stays until the answer
  // arrives, so the empty-canvas prompt doesn't flash.
  const fetchedZoneRef = useRef(timeZone);
  useEffect(() => {
    if (fetchedZoneRef.current === timeZone) return;
    fetchedZoneRef.current = timeZone;
    if (gardenId) refetch();
  }, [timeZone, gardenId, refetch]);

  const earlierSeasons = useMemo(
    () => layoutSeasons.filter(s => s < currentSeason),
    [layoutSeasons, currentSeason],
  );

  return { currentSeason, nextSeason, layoutSeasons, earlierSeasons, loadedGardenId, refetch };
}
