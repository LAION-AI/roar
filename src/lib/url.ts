import { conference } from '../data/conference';

// Internal links must carry the base path (e.g. /roar on projects.laion.ai).
const base = import.meta.env.BASE_URL.replace(/\/$/, '');

export const href = (path: string) =>
  /^(https?:|mailto:|#)/.test(path) ? path : `${base}${path.startsWith('/') ? path : `/${path}`}`;

/** The ROAR news sign-up service. PUBLIC_NEWS_URL points a local build at a local copy. */
export const newsUrl = (import.meta.env.PUBLIC_NEWS_URL || conference.news).replace(/\/$/, '');
