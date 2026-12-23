// nextEpisode.ts - The episode that follows another one, across the end of a season.
import { getMediaDetails, getTVSeasonEpisodes, type EpisodeItem } from './tmdb.ts';

/** The episode after `episode` in a season's list; undefined after the last one. */
export function nextInSeason(list: EpisodeItem[], season: number, episode: number): EpisodeItem | undefined {
  let next: EpisodeItem | undefined;
  for (const e of list) {
    if (e.seasonNumber === season && e.episodeNumber > episode && (!next || e.episodeNumber < next.episodeNumber)) next = e;
  }
  return next;
}

/** The first season after `season` (specials, season 0, never follow anything). */
export function seasonAfter(seasons: { seasonNumber: number }[] | undefined, season: number): number | undefined {
  const later = (seasons ?? []).map(s => s.seasonNumber).filter(n => n > season && n > 0);
  return later.length > 0 ? Math.min(...later) : undefined;
}

/** Where the show goes on after a season: that season's released episodes, or none. */
export async function nextSeasonEpisodes(tvId: number, season: number): Promise<EpisodeItem[]> {
  const next = seasonAfter((await getMediaDetails(tvId, 'tv')).seasons, season);
  if (next === undefined) return [];
  return [...await getTVSeasonEpisodes(tvId, next)].sort((a, b) => a.episodeNumber - b.episodeNumber);
}

/** The released episode after this one: in the same season, else the first of the next. */
export async function episodeAfter(tvId: number, season: number, episode: number): Promise<EpisodeItem | undefined> {
  const list = await getTVSeasonEpisodes(tvId, season);
  // A season whose list is missing says nothing about its end.
  if (list.length === 0) return undefined;
  return nextInSeason(list, season, episode) ?? (await nextSeasonEpisodes(tvId, season))[0];
}
