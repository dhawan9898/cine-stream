// youtubeMatch.ts - Which film is this YouTube upload? Pure rules, used by youtubeFilms.ts.
//
// Upload titles are free text ("Sarrainodu Full Hindi Dubbed Movie | Allu Arjun, Rakul Preet") and film
// titles repeat, so the name alone never decides: the length must fit, and someone from the film or its release
// year must be named in the upload (or the length must fit almost to the minute). No match is better than the
// wrong film.

export interface Upload {
  videoId: string;
  title: string;
  description: string;
  minutes: number;
}

export interface Film {
  id: number;
  /** Title, original title and alternative titles. */
  titles: string[];
  year?: number;
  runtime?: number;
  /** Leading cast and director. */
  people: string[];
}

const LANGUAGES: Record<string, string> = {
  hindi: 'hi', telugu: 'te', tamil: 'ta', malayalam: 'ml', kannada: 'kn', bengali: 'bn', bangla: 'bn',
  marathi: 'mr', punjabi: 'pa', gujarati: 'gu', bhojpuri: 'bho', english: 'en'
};
const LANGUAGE_WORDS = Object.keys(LANGUAGES).join('|');

const NOT_A_FILM = /\b(jukebox|scenes?|songs?|trailers?|teasers?|back to back|compilation|interview|making of|episodes?|double bill|review|explained|part[ -]?\d+)\b/i;
/** "Allu Arjun Hit Movies" is a collection; "Izzat Ki Roti Full Movie | 90s Action Movies" is one film. */
const isCollection = (title: string) => /\bmovies\b/i.test(title) && !/\b(full|movie|film)\b/i.test(title);
/** Words that surround a film's name in upload titles without being part of it. */
const AROUND = new RegExp(`^(${LANGUAGE_WORDS}|full|length|dubbed|movies?|films?|hd|fhd|uhd|4k|8k|ultra|1080p|720p|blockbuster|super|superhit|hit|new|latest|released?|best|old|classic|official|south|indian|bollywood|tollywood|kollywood|hollywood|action|comedy|romantic|romance|horror|thriller|drama|family|love|with|starring|(19|20)\\d{2})$`);

const MIN_MINUTES = 60;
const MAX_MINUTES = 300;

/** Lower case words only: accents and punctuation gone, '&' as 'and'. Keeps Indian scripts' vowel signs. */
export function normalizeText(t: string): string {
  return t.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

export function looksLikeFullFilm(u: Upload): boolean {
  return u.minutes >= MIN_MINUTES && u.minutes <= MAX_MINUTES && !NOT_A_FILM.test(u.title) && !isCollection(u.title);
}

/**
 * Whether the upload's title gives `name` as a film's name: the words in order, however they are spaced or
 * punctuated ("KGF Chapter 1", "Golmaal - Fun Unlimited"), and standing on their own. A word stuck to them
 * makes it another film: "Welcome" is not in "Welcome Back", nor "Hera Pheri" in "Phir Hera Pheri".
 */
export function namesFilm(uploadTitle: string, name: string): boolean {
  const wanted = normalizeText(name).replace(/ /g, '');
  if (!wanted) return false;
  const words: string[] = [];
  /** Indexes in `words` where a new part of the title starts (after a bracket, a bar, a dash...). */
  const starts = new Set<number>([0]);
  for (const part of uploadTitle.split(/[|｜•~()[\]{}"“”,!?/#:]+|\s[-–—]+\s|[-–—]+\s|\s[-–—]+/)) {
    starts.add(words.length);
    words.push(...normalizeText(part).split(' ').filter(Boolean));
  }
  starts.add(words.length);
  for (let from = 0; from < words.length; from++) {
    if (!starts.has(from) && !AROUND.test(words[from - 1])) continue;
    let joined = '';
    for (let to = from; to < words.length && joined.length < wanted.length; to++) {
      joined += words[to];
      if (joined === wanted && (starts.has(to + 1) || AROUND.test(words[to + 1]))) return true;
    }
  }
  return false;
}

/** The language spoken, from the upload's title ("Hindi Dubbed", "Telugu Full Movie"), else the channel's. */
export function uploadLanguage(uploadTitle: string, channelLanguage: string): string {
  const t = uploadTitle.replace(new RegExp(`\\b(${LANGUAGE_WORDS})\\s+(sub|subs|subtitles?|subtitled)\\b`, 'gi'), ' ');
  const dubbed = new RegExp(`\\b(${LANGUAGE_WORDS})\\s+dub|dubbed in (${LANGUAGE_WORDS})\\b`, 'i').exec(t);
  const word = dubbed ? dubbed[1] ?? dubbed[2] : new RegExp(`\\b(${LANGUAGE_WORDS})\\b`, 'i').exec(t)?.[1];
  return word ? LANGUAGES[word.toLowerCase()] : channelLanguage;
}

/** 0 when `film` is not shown to be this upload; otherwise higher is surer. */
export function matchScore(u: Upload, film: Film): number {
  const names = new Set(film.titles.map(normalizeText).filter(Boolean));
  if (!film.titles.some(t => namesFilm(u.title, t))) return 0;
  // Dubbed and TV cuts run shorter than the film, intros a little longer.
  if (film.runtime) {
    const ratio = u.minutes / film.runtime;
    if (ratio < 0.7 || ratio > 1.15) return 0;
  }
  const text = ` ${normalizeText(`${u.title} ${u.description}`)} `;
  const people = new Set(film.people.map(normalizeText).filter(p => p.length >= 4 && text.includes(` ${p} `) && !names.has(p))).size;
  // A year in an upload's title is often the upload's own, so a different one proves nothing.
  const years = (u.title.match(/\b(19|20)\d{2}\b/g) ?? []).map(Number);
  const yearFits = film.year !== undefined && years.some(y => Math.abs(y - film.year!) <= 1);
  // A long enough name and the same length, give or take 2%: no other film fits both.
  const sameLength = !!film.runtime && Math.abs(u.minutes / film.runtime - 1) <= 0.02 && film.titles.some(t => normalizeText(t).length >= 8 && namesFilm(u.title, t));
  if (people === 0 && !(yearFits && film.runtime) && !sameLength) return 0;
  return people * 2 + (yearFits ? 3 : 0) + (film.runtime ? 1 : 0) + (sameLength ? 1 : 0);
}
