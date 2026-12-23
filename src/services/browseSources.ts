// browseSources.ts - Describes the lists a Browse page can show (a genre, or
// one of Home's rails), so a single screen handles all of them.
import {
  getPopularMovies,
  getPopularTV,
  getTopRatedMovies,
  getTopRatedTV,
  getTrending,
  getPersonTitles,
  getOnTheAirTV,
  type MediaItem
} from './tmdb.ts';

export type SortBy = 'popularity.desc' | 'vote_average.desc' | 'primary_release_date.desc';

export const SORT_OPTIONS: { id: SortBy; label: string }[] = [
  { id: 'popularity.desc', label: 'Popular' },
  { id: 'vote_average.desc', label: 'Top Rated' },
  { id: 'primary_release_date.desc', label: 'Newest' }
];

export interface BrowseSource {
  key: string;
  title: string;
  // Present for category pages only: lets the Categories switcher highlight
  // it and enables the sort chips.
  category?: { key: string; filter: 'all' | 'movie' | 'tv' };
  // A set list (a person's titles): the genre chips, which look up the catalogue, are left out.
  fixed?: boolean;
  load: (page: number, sortBy: SortBy) => Promise<MediaItem[]>;
}

export const POPULAR_MOVIES: BrowseSource = { key: 'popular-movies', title: 'Popular Movies', load: getPopularMovies };
export const POPULAR_TV: BrowseSource = { key: 'popular-tv', title: 'Popular TV Shows', load: getPopularTV };
export const TOP_RATED_MOVIES: BrowseSource = { key: 'top-rated', title: 'Top Rated Movies', load: getTopRatedMovies };
export const ON_THE_AIR: BrowseSource = { key: 'on-the-air', title: 'New Episodes On The Air', load: getOnTheAirTV };
export const TOP_RATED_TV: BrowseSource = { key: 'top-rated-tv', title: 'Top Rated TV Shows', load: getTopRatedTV };
// Trending has a single page; later pages are empty so Browse stops paging.
export const TRENDING_ALL: BrowseSource = { key: 'trending-all', title: 'Trending Now', load: page => (page > 1 ? Promise.resolve([]) : getTrending('all', 'week')) };

/** Films and shows of one person, from Search or a title page's cast. */
export function personSource(person: { id: number; name: string }): BrowseSource {
  return {
    key: `person-${person.id}`,
    title: person.name,
    fixed: true,
    load: async (page, sortBy) => {
      if (page > 1) return [];
      const items = [...await getPersonTitles(person.id)];
      // Already in order of popularity; a few votes cannot top the rated list.
      if (sortBy === 'vote_average.desc') items.sort((a, b) => ((b.voteCount ?? 0) >= 50 ? b.voteAverage : 0) - ((a.voteCount ?? 0) >= 50 ? a.voteAverage : 0));
      if (sortBy === 'primary_release_date.desc') items.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate));
      return items;
    }
  };
}
