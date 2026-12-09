/**
 * Automatische Wikimedia-Commons-Bildsuche (PLAN.md E49, revidiert E44).
 *
 * DETERMINISTISCH: reine MediaWiki-API-Abfrage, KEINE LLM-Turns, keine Tokens.
 * Das war E44s Haupteinwand gegen automatische Bildsuche (Token-Kosten +
 * Interpretationsrisiko unbeaufsichtigt in CI) — beides entfällt hier, weil
 * Auswahl + Lizenz-Mapping regelbasiert sind.
 *
 * Läuft als FALLBACK NACH der kuratierten Whitelist (selectWhitelistImage):
 * ein Pressefoto der zitierten Institution schlägt immer ein Commons-Symbolbild.
 *
 * RESTRISIKO (E49, bewusst akzeptiert): Commons ist User-Upload — Lizenz-Tags
 * nicht garantiert korrekt (Copyfraud), und CC deckt keine
 * Persönlichkeitsrechte (§ 78 UrhG). Guards mildern, eliminieren nicht:
 *   - nur Lizenzen aus der Allowlist (commonsLicenseToAllowlist)
 *   - extmetadata `Restrictions` muss leer sein (Marken-/Personenrechte-Flag)
 *   - Agentur-Marker im Urheber ⇒ ablehnen
 *   - Sensitivity-/Framing-Gate liegt beim Aufrufer (run.ts): kein Commons bei
 *     high-sensitivity/high-framing Stories (Verbrechen/Opfer/Kinder)
 *   - `kind` IMMER 'symbol' ⇒ Layout kennzeichnet „(Symbolbild)"
 * Jeder Fehler/Zweifel ⇒ Rückgabe null = Artikel ohne Bild (nie Abbruch).
 *
 * E60 (Neuaufbau): Suchbegriffe kommen aus dem Draft (`imageHint`, kein eigener
 * LLM-Call) statt aus großgeschriebenen deutschen Titelwörtern:
 *   1. entity → Hauptbild des Wikipedia-Artikels (de, dann en) — kuratiert und
 *      passend für Personen/Orte/Institutionen; Hochformat wird auf 16:9 zugeschnitten.
 *   2. scene  → englische Commons-Volltextsuche nach einem Symbolfoto.
 * Die Ressort-Ersatzbilder (immer „Parlament Wien" für Politik) sind entfallen.
 */
import { commonsLicenseToAllowlist, LICENSE_URLS } from '../../src/config/images.ts';
import { AGENCY_MARKERS, sanitizeDraftImage } from './image.ts';
import type { DraftImage } from './types.ts';

const API_ENDPOINT = 'https://commons.wikimedia.org/w/api.php';
const REQUEST_TIMEOUT_MS = 15_000;
const SEARCH_LIMIT = 20;
const THUMB_WIDTH = 1600;
// Muss zu den Hero-Guards in image.ts passen (MIN_SOURCE_WIDTH/MIN_ASPECT_RATIO) —
// hier vorab filtern spart Downloads, die downloadAndProcessImage eh verwerfen würde.
const MIN_WIDTH = 800;
const MIN_ASPECT_RATIO = 1.2;
// Nur raster-Formate, die als Hero taugen; SVG/TIFF/GIF bewusst raus.
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const USER_AGENT =
  'NeueNachrichten/1.0 (+https://neuenachrichten.at; Commons-Bildsuche fuer Artikel)';

interface CommonsImageInfo {
  url?: string;
  thumburl?: string;
  descriptionurl?: string;
  width?: number;
  height?: number;
  mime?: string;
  extmetadata?: Record<string, { value?: string }>;
}

interface CommonsPage {
  title?: string;
  index?: number;
  imageinfo?: CommonsImageInfo[];
}

export interface CommonsSelection {
  image: DraftImage;
  /** Commons-Dateititel (für Log/Audit). */
  fileTitle: string;
  /** 'entity' = Wikipedia-Hauptbild; 'scene' = Symbolfoto-Suche. */
  match: 'entity' | 'scene';
  /** Auf 16:9 zuschneiden (Hochformat-Porträts); Caption trägt dann „(Ausschnitt)". */
  crop: boolean;
}

// Wikipedia-Hauptbilder sind oft Hochformat-Porträts — zugelassen, weil sie per
// Smart-Crop (sharp attention) auf 16:9 kommen. Breite muss das hergeben.
const ENTITY_MIN_RATIO = 0.6;
const NON_PHOTO_PATTERN =
  /(?<!\p{L})(map|karte|location|locator|lagekarte|logo|wappen|coat of arms|flag|flagge|diagram|diagramm|chart|signature|unterschrift|seal|emblem)(?!\p{L})/iu;
const WIKIPEDIA_LANGS = ['de', 'en'];

/**
 * Bild für einen Draft anhand seines imageHint: erst Wikipedia-Hauptbild der
 * Entität, dann Commons-Symbolfoto zur Szene. Wirft NIE — Fehler ⇒ null.
 */
export async function selectCommonsImage(
  draft: { title: string; description: string },
  hint: { entity: string | null; scene: string | null } | null | undefined,
): Promise<CommonsSelection | null> {
  if (!hint) return null;
  try {
    if (hint.entity) {
      for (const lang of WIKIPEDIA_LANGS) {
        const file = await wikipediaLeadImage(lang, hint.entity);
        if (!file) continue;
        const [page] = await commonsFileInfo(file);
        const candidate = page && buildCandidate(page, draft, 'entity', ENTITY_MIN_RATIO, hint.entity);
        if (candidate) return candidate;
      }
    }
    if (hint.entity) {
      // Kein taugliches Hauptbild (Karte/Logo/Lizenz) ⇒ Commons-Suche nach dem Namen.
      const name = hint.entity.toLowerCase();
      for (const filter of [' incategory:Quality_images', '']) {
        const pages = sortByRelevance(await searchCommons(`"${hint.entity}" filetype:bitmap${filter}`));
        for (const page of pages) {
          // Dateititel muss mit dem Namen BEGINNEN — „enthält" zog für Institutionen
          // beliebige Personenfotos („Mag. X, Leiter … im Bundesministerium für Inneres").
          if (!(page.title ?? '').toLowerCase().replace(/^file:/, '').startsWith(name)) continue;
          const candidate = buildCandidate(page, draft, 'entity', ENTITY_MIN_RATIO, hint.entity);
          if (candidate) return candidate;
        }
      }
    }
    if (hint.scene) {
      const words = hint.scene.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
      // Nur Commons-„Quality images" (geprüfte Fotoqualität, saubere Titel) — die offene
      // Suche lieferte „Austrian School economists" für „austrian school". Findet die volle
      // Szene nichts, die ersten zwei Wörter (Commons-Suche verknüpft per UND).
      const queries = [hint.scene, ...(words.length > 2 ? [words.slice(0, 2).join(' ')] : [])];
      for (const query of queries) {
        const queryWords = query.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
        const pages = sortByRelevance(await searchCommons(`${query} filetype:bitmap incategory:Quality_images`));
        for (const page of pages) {
          const candidate = buildCandidate(page, draft, 'scene', MIN_ASPECT_RATIO);
          if (!candidate) continue;
          // ALLE Wörter der Anfrage im DATEITITEL — die Beschreibung ist zu geschwätzig
          // („left bank" traf „west bank village").
          const haystack = candidate.fileTitle.toLowerCase();
          // Ganze Wörter (Unicode-Grenzen) — „car" darf nicht in „Carinthia" treffen.
          if (queryWords.every((w) => wholeWord(w).test(haystack))) return candidate;
        }
      }
    }
    return null;
  } catch (error) {
    console.warn(`Commons-Bildsuche fehlgeschlagen: ${(error as Error).message}`);
    return null;
  }
}

/** Ganzes Wort (optional Plural-s), Unicode-Grenzen statt \b (Umlaute). */
function wholeWord(word: string): RegExp {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<!\\p{L})${escaped}s?(?!\\p{L})`, 'iu');
}

/** Dateiname des Hauptbilds (pageimage) eines Wikipedia-Artikels, sonst null. */
async function wikipediaLeadImage(lang: string, title: string): Promise<string | null> {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    prop: 'pageimages',
    piprop: 'name',
    redirects: '1',
    titles: title,
  });
  const data = (await apiGet(`https://${lang}.wikipedia.org/w/api.php?${params}`)) as {
    query?: { pages?: { pageimage?: string; missing?: boolean }[] };
  };
  return data.query?.pages?.[0]?.pageimage ?? null;
}

/** imageinfo einer konkreten Datei auf Commons (lokale, unfreie Wikipedia-Dateien fehlen dort ⇒ []). */
export async function commonsFileInfo(fileName: string): Promise<CommonsPage[]> {
  const params = new URLSearchParams({ ...IMAGEINFO_PARAMS, titles: `File:${fileName}` });
  const data = (await apiGet(`${API_ENDPOINT}?${params}`)) as {
    query?: { pages?: (CommonsPage & { missing?: boolean })[] };
  };
  return (data.query?.pages ?? []).filter((p) => !p.missing);
}

async function apiGet(url: string): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`Wikimedia-API HTTP ${response.status}`);
  return response.json();
}

/** generator=search liefert Seiten unsortiert — `index` = Relevanz-Reihenfolge. */
function sortByRelevance(pages: CommonsPage[]): CommonsPage[] {
  return pages.sort((a, b) => (a.index ?? 1e9) - (b.index ?? 1e9));
}

const IMAGEINFO_PARAMS = {
  action: 'query',
  format: 'json',
  formatversion: '2',
  prop: 'imageinfo',
  iiprop: 'url|size|mime|extmetadata',
  iiurlwidth: String(THUMB_WIDTH),
  iiextmetadatafilter: 'License|LicenseShortName|LicenseUrl|Artist|Restrictions|ImageDescription',
  // Beschreibung deutsch, falls vorhanden (sonst liefert Commons die Default-Sprache).
  iiextmetadatalanguage: 'de',
};

async function searchCommons(query: string): Promise<CommonsPage[]> {
  const params = new URLSearchParams({
    ...IMAGEINFO_PARAMS,
    generator: 'search',
    gsrsearch: query,
    gsrnamespace: '6', // File:
    gsrlimit: String(SEARCH_LIMIT),
  });
  const data = (await apiGet(`${API_ENDPOINT}?${params}`)) as { query?: { pages?: CommonsPage[] } };
  return data.query?.pages ?? [];
}

/**
 * Baut aus einer Commons-Seite einen geprüften DraftImage-Kandidaten oder null.
 * Jeder Guard-Verstoß ⇒ null (Kandidat übersprungen).
 */
function buildCandidate(
  page: CommonsPage,
  draft: { title: string; description: string },
  match: 'entity' | 'scene',
  minRatio: number,
  /** Bei Entity-Bildern: Name als Bildunterschrift — die Commons-Beschreibung nennt oft
   * den Anlass der Aufnahme (andere Personen, Termine) und führt in die Irre. */
  entityLabel?: string,
): CommonsSelection | null {
  const info = page.imageinfo?.[0];
  if (!info) return null;
  // Karten, Logos, Wappen, Flaggen, Diagramme taugen nicht als Artikelbild (Wikipedia-
  // Hauptbilder von Städten/Institutionen sind oft genau das).
  if (NON_PHOTO_PATTERN.test(page.title ?? '')) return null;

  const { width, height, mime } = info;
  if (!mime || !ALLOWED_MIME.has(mime)) return null;
  if (!width || !height || width < MIN_WIDTH || width / height < minRatio) return null;

  const downloadUrl = info.thumburl ?? info.url;
  const sourceUrl = info.descriptionurl;
  if (!isHttps(downloadUrl) || !isHttps(sourceUrl)) return null;

  const meta = info.extmetadata ?? {};
  // Restrictions non-empty ⇒ Marken-/Persönlichkeits-/Sonderauflage — ablehnen.
  if (emv(meta, 'Restrictions')) return null;

  const license = commonsLicenseToAllowlist(emv(meta, 'License') ?? '', emv(meta, 'LicenseShortName'));
  if (!license) return null;

  const author = resolveAuthor(stripTags(emv(meta, 'Artist')), license);
  if (!author) return null;
  if (AGENCY_MARKERS.test(author)) return null;
  // „Urheber" = abgebildete Person ⇒ fast immer ein hochgeladenes Pressefoto mit
  // erfundener Lizenz (z. B. CC0-„Selbstporträt" von einer Presseseite) — ablehnen.
  if (entityLabel && normalizeName(author) === normalizeName(entityLabel)) return null;

  const licenseUrl = emv(meta, 'LicenseUrl');
  // Public Domain hat keine Lizenz-URL — dann belegt die Dateibeschreibungsseite
  // den Status (vorher wurden dadurch alle PD-Bilder, z. B. US-Regierungsfotos, verworfen).
  const termsUrl = isHttps(licenseUrl) ? licenseUrl! : (LICENSE_URLS[license] ?? sourceUrl!);
  if (!isHttps(termsUrl)) return null;

  const description = stripTags(emv(meta, 'ImageDescription'));
  const shortName = emv(meta, 'LicenseShortName') ?? license;
  const crop = width / height < 16 / 9 - 0.05;
  const label = entityLabel || description || draft.title;
  const alt = truncate(label, 150);
  // CC verlangt Kennzeichnung von Bearbeitungen — Zuschnitt sichtbar in der Caption.
  const caption = crop ? `${truncate(label, 108)} (Ausschnitt)` : truncate(label, 120);

  // termsQuote: wahrheitsgemäße Herkunftsangabe der Lizenz (≥15 Zeichen für
  // sanitizeDraftImage). Der eigentliche Beleg ist sourceUrl = Dateiseite.
  const termsQuote = `Lizenzangabe „${shortName}“ laut Dateibeschreibungsseite auf Wikimedia Commons.`;

  // kind IMMER 'symbol' — Commons-Bild zeigt nie das konkrete Ereignis.
  return finalize(
    {
      downloadUrl: downloadUrl!,
      alt,
      caption,
      kind: 'symbol',
      credit: { author, license, sourceUrl: sourceUrl!, termsUrl, termsQuote },
    },
    page.title ?? '(unbekannt)',
    match,
    crop,
  );
}

/** Letzter Gate: durch sanitizeDraftImage (dieselben Regeln wie Whitelist/Backfill). */
function finalize(
  image: DraftImage,
  fileTitle: string,
  match: 'entity' | 'scene',
  crop: boolean,
): CommonsSelection | null {
  const sanitized = sanitizeDraftImage(image);
  return sanitized ? { image: sanitized, fileTitle, match, crop } : null;
}

/**
 * Urheber bestimmen: BY/BY-SA verlangen Namensnennung ⇒ ohne Artist ablehnen
 * (null). CC0/Public Domain dürfen anonym sein ⇒ neutraler Fallback.
 */
function resolveAuthor(artist: string, license: string): string | null {
  if (artist) return artist;
  if (license === 'CC0 1.0' || license === 'Public Domain') return 'Wikimedia Commons';
  return null;
}

function emv(meta: Record<string, { value?: string }>, key: string): string | undefined {
  const value = meta[key]?.value?.trim();
  return value ? value : undefined;
}

/** Artist/Description sind oft HTML — Tags strippen, Whitespace normalisieren. */
function stripTags(html: string | undefined): string {
  if (!html) return '';
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeName(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function truncate(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1).trimEnd()}…`;
}

function isHttps(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}
