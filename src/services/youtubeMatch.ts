// youtubeMatch.ts - Which film is this YouTube upload? Pure rules, used by scripts/youtube-index.ts.
//
// Upload titles are free text ("Sarrainodu Full Hindi Dubbed Movie | Allu Arjun, Rakul Preet") and film
// titles repeat, so the name alone never decides: the length must fit, and either someone from the film
// must be named in the upload or its release year must be. No match is better than the wrong film.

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

const NOT_A_FILM = /\b(jukebox|scenes?|songs?|trailers?|teasers?|back to back|compilation|interview|making of|episodes?|double bill|movies|part[ -]?\d+)\b/i;
const HARD_NOISE = /\b(full|dubbed|movie|film|hd|fhd|uhd|4k|1080p|720p|blockbuster|superhit|super hit|new released?|latest)\b/i;
const SOFT_NOISE = new RegExp(`\\b(${LANGUAGE_WORDS}|bollywood|tollywood|kollywood|hollywood|south|action|comedy|romantic|horror)\\b`, 'i');

const MIN_MINUTES = 60;
const MAX_MINUTES = 300;

/** Lower case words only: accents and punctuation gone, '&' as 'and'. Keeps Indian scripts' vowel signs. */
export function normalizeText(t: string): string {
  return t.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

export function looksLikeFullFilm(u: Upload): boolean {
  return u.minutes >= MIN_MINUTES && u.minutes <= MAX_MINUTES && !NOT_A_FILM.test(u.title);
}

/** The names the upload may be giving its film, likeliest first (at most 3). */
export function titleCandidates(uploadTitle: string): string[] {
  const out: string[] = [];
  const add = (s: string) => {
    const clean = s.replace(/^[\s:.,-]+|[\s:.,-]+$/g, '').trim();
    if (normalizeText(clean).length >= 2 && !out.some(o => normalizeText(o) === normalizeText(clean))) out.push(clean);
  };
  const cut = (s: string, re: RegExp) => { const m = re.exec(s); return m ? s.slice(0, m.index) : s; };
  const parts = uploadTitle.replace(/\([^)]*\)|\[[^\]]*\]|#\S+/g, ' ').split(/[|｜•~]+|\s[-–—]+\s/);
  for (const part of parts) {
    const hard = cut(part, HARD_NOISE);
    const soft = cut(hard, SOFT_NOISE);
    if (soft.trim()) add(soft);
    if (hard.trim()) add(hard);
  }
  return out.slice(0, 3);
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
  if (!titleCandidates(u.title).some(c => names.has(normalizeText(c)))) return 0;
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
  if (people === 0 && !(yearFits && film.runtime)) return 0;
  return people * 2 + (yearFits ? 3 : 0) + (film.runtime ? 1 : 0);
}

/** The one film this upload is, or null when none is shown to be, or two are equally likely. */
export function pickFilm(u: Upload, films: Film[]): Film | null {
  const scored = films.map(film => ({ film, score: matchScore(u, film) })).filter(s => s.score > 0).sort((a, b) => b.score - a.score);
  if (!scored.length || (scored.length > 1 && scored[0].score === scored[1].score)) return null;
  return scored[0].film;
}
