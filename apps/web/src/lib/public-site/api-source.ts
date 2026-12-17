/**
 * Reads the published catalog from the read-only public API (GET /api/public/catalog)
 * and maps it to the website types. Server-side only: pages are rendered on the
 * server. Successful responses are cached across requests; `queries.ts`
 * deduplicates reads during a single page render.
 */
import { unstable_cache } from "next/cache";
import { connection } from "next/server";
import type { DanceStyle, PublicProfessor, PublicSocialLinks, ScheduleEntry, WeekDay } from "./types";
import { fetchPublicApi } from "./public-api-fetch";

const options = { revalidate: 300, tags: ["public-site"] };

async function apiBase() {
  // The Services binding is available when a request reaches Next.js.
  await connection();
  const internalOrigin = process.env.API_INTERNAL_URL;
  if (internalOrigin) return `${internalOrigin.replace(/\/+$/, "")}/api`;
  if (process.env.VERCEL === "1") throw new Error("Missing Vercel Services binding API_INTERNAL_URL");
  return (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api").replace(/\/+$/, "");
}

interface ApiImage {
  src: string;
  width?: number;
  height?: number;
}

interface ApiCatalog {
  styles: {
    slug: string;
    name: string;
    tagline: string;
    description: string[];
    image: ApiImage;
    levels: string[];
    professorSlugs: string[];
  }[];
  professors: {
    slug: string;
    displayName: string;
    firstName: string;
    lastName?: string;
    bioShort: string;
    bio: string[];
    avatar: ApiImage;
    instagram?: string;
    promoVideoUrl?: string;
    disciplines: string[];
  }[];
  schedule: {
    slotId: string;
    classId: string;
    day: string;
    startTime: string;
    endTime: string;
    className: string;
    style: { slug: string; name: string };
    styleSlugs: string[];
    professors: { slug: string; displayName: string }[];
    levels: string[];
  }[];
}

export interface PublicCatalog {
  styles: DanceStyle[];
  professors: PublicProfessor[];
  entries: ScheduleEntry[];
}

/** Public URL of a rhythm page: /clases/{seoSlug}. */
export function seoSlugFor(slug: string): string {
  return `${slug}-la-plata`;
}

export function mapCatalog(data: ApiCatalog): PublicCatalog {
  const styles: DanceStyle[] = data.styles.map((style) => ({
    id: style.slug,
    slug: style.slug,
    seoSlug: seoSlugFor(style.slug),
    name: style.name,
    tagline: style.tagline,
    description: style.description,
    image: {
      ...style.image,
      alt: `${style.name} en M&M Academia de Baile, La Plata`,
      focus: "50% 35%"
    },
    levels: style.levels,
    professorSlugs: style.professorSlugs,
    faq: [],
    isPlaceholderCopy: false
  }));

  const professors: PublicProfessor[] = data.professors.map((professor) => ({
    id: professor.slug,
    slug: professor.slug,
    displayName: professor.displayName,
    firstName: professor.firstName,
    lastName: professor.lastName,
    disciplines: professor.disciplines,
    bioShort: professor.bioShort,
    bio: professor.bio,
    avatar: {
      ...professor.avatar,
      alt: `${professor.displayName}, profesor/a de baile en M&M Academia de Baile`,
      focus: "50% 25%"
    },
    instagram: professor.instagram,
    promoVideoUrl: professor.promoVideoUrl,
    isPlaceholder: false
  }));

  const seoBySlug = new Map(styles.map((style) => [style.slug, style.seoSlug]));
  const entries: ScheduleEntry[] = data.schedule.map((entry) => ({
    slotId: entry.slotId,
    classId: entry.classId,
    day: entry.day as WeekDay,
    startTime: entry.startTime,
    endTime: entry.endTime,
    className: entry.className,
    style: {
      slug: entry.style.slug,
      name: entry.style.name,
      seoSlug: seoBySlug.get(entry.style.slug) ?? seoSlugFor(entry.style.slug)
    },
    styleSlugs: entry.styleSlugs,
    professors: entry.professors,
    levels: entry.levels
  }));

  return { styles, professors, entries };
}

const loadCatalog = unstable_cache(async (base: string): Promise<PublicCatalog> => {
  const response = await fetchPublicApi(`${base}/public/catalog`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Public API responded ${response.status}`);
  }
  const data: unknown = await response.json();
  if (!data || typeof data !== "object" ||
      !Array.isArray((data as ApiCatalog).styles) || !(data as ApiCatalog).styles.length ||
      !Array.isArray((data as ApiCatalog).professors) ||
      !Array.isArray((data as ApiCatalog).schedule)) {
    throw new Error("Public API returned an empty or invalid catalog");
  }
  return mapCatalog(data as ApiCatalog);
}, ["public-catalog"], options);

export async function fetchCatalogFromApi(): Promise<PublicCatalog> {
  return loadCatalog(await apiBase());
}

/** Links shown in the public footer; the API only returns configured, safe social URLs. */
const loadSocialLinks = unstable_cache(async (base: string): Promise<PublicSocialLinks> => {
  const response = await fetchPublicApi(`${base}/public/social-links`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Public social links API responded ${response.status}`);
  }
  return (await response.json()) as PublicSocialLinks;
}, ["public-social-links"], options);

export async function fetchPublicSocialLinksFromApi(): Promise<PublicSocialLinks> {
  return loadSocialLinks(await apiBase());
}

interface ApiSiteImages {
  academySpace: Partial<Record<"tall" | "wide" | "detail", { src: string; width?: number; height?: number }>>;
}

const loadSiteImages = unstable_cache(async (base: string): Promise<ApiSiteImages> => {
  const response = await fetchPublicApi(`${base}/public/site-images`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Public site images API responded ${response.status}`);
  }
  return (await response.json()) as ApiSiteImages;
}, ["public-site-images"], options);

export async function fetchPublicSiteImagesFromApi(): Promise<ApiSiteImages> {
  return loadSiteImages(await apiBase());
}
