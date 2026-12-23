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
export function seasonAfter(seasons: number[], season: number): number | undefined {
  const later = seasons.filter(n => n > season && n > 0);
  return later.length > 0 ? Math.min(...later) : undefined;
}

/** The episode lists of a show: the released episodes of a season, and its released season numbers. */
export interface EpisodeSource {
  episodes: (season: number) => Promise<EpisodeItem[]>;
  seasons: () => Promise<number[]>;
}

export const tmdbEpisodes = (tvId: number): EpisodeSource => ({
  episodes: season => getTVSeasonEpisodes(tvId, season),
  seasons: () => getMediaDetails(tvId, 'tv').then(d => (d.seasons ?? []).map(s => s.seasonNumber))
});

/** Where the show goes on after a season: that season's released episodes in order, or none. */
export async function nextSeasonEpisodes(source: EpisodeSource, season: number): Promise<EpisodeItem[]> {
  const next = seasonAfter(await source.seasons(), season);
  if (next === undefined) return [];
  return [...await source.episodes(next)].sort((a, b) => a.episodeNumber - b.episodeNumber);
}

export interface NextEpisode { season: number; episode: number; episodes: EpisodeItem[] }

/**
 * The released episode after this one, or null when the viewer is caught up. Continue Watching, the
 * title page and the Library all ask here; the player uses the two functions it is made of.
 */
export async function nextEpisodeAfter(source: EpisodeSource, season: number, episode: number): Promise<NextEpisode | null> {
  const current = await source.episodes(season);
  // An empty list for a season that was just watched means the data is missing, not that the show ended.
  if (current.length === 0) throw new Error(`No episode list for season ${season}`);
  const following = nextInSeason(current, season, episode);
  if (following) return { season, episode: following.episodeNumber, episodes: current };
  const episodes = await nextSeasonEpisodes(source, season);
  return episodes.length > 0 ? { season: episodes[0].seasonNumber, episode: episodes[0].episodeNumber, episodes } : null;
}
