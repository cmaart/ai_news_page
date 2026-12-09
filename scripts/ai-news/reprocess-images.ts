/**
 * Bestandspflege für Commons-Bilder (PLAN.md E60, Nachtrag E61).
 *
 *  1. Alle Commons-Heroes mit „(Ausschnitt)" werden aus der Originaldatei neu
 *     gerendert (aktuelle Zuschnitt-/Hintergrund-Logik aus image.ts).
 *  2. `--entity <slug>=<Wikipedia-Titel>` sucht für einen Artikel ein neues
 *     Entity-Bild (z. B. wenn sich der Fokus der Story verschoben hat).
 *  3. Bestehende Bilder, deren Urheber gleich der abgebildeten Entität ist
 *     (Copyfraud-Verdacht), werden gemeldet.
 *
 * Bild-YAML wird textuell ersetzt (restliches Frontmatter byte-identisch).
 *
 * Aufruf: npx tsx scripts/ai-news/reprocess-images.ts [--entity slug=Name ...]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import matter from 'gray-matter';
import { stringify } from 'yaml';
import { ARTICLES_DIR } from './article.ts';
import { commonsFileInfo, selectCommonsImage } from './commons.ts';
import { downloadAndProcessImage } from './image.ts';

const overrides = new Map<string, string>();
process.argv.forEach((arg, i) => {
  if (arg !== '--entity') return;
  const [slug, ...name] = (process.argv[i + 1] ?? '').split('=');
  if (slug && name.length) overrides.set(slug, name.join('='));
});
const nowIso = new Date().toISOString();

interface ImageFm {
  alt?: string;
  caption?: string;
  credit?: { author?: string; sourceUrl?: string };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

for (const file of readdirSync(ARTICLES_DIR).filter((f) => f.endsWith('.mdx'))) {
  const slug = file.replace(/\.mdx$/, '');
  const path = join(ARTICLES_DIR, file);
  const raw = readFileSync(path, 'utf8');
  const data = matter(raw).data as { title?: string; description?: string; image?: ImageFm };
  const image = data.image;
  const override = overrides.get(slug);

  if (override) {
    const selection = await selectCommonsImage(
      { title: String(data.title), description: String(data.description) },
      { entity: override, scene: null },
    );
    if (!selection) {
      console.error(`✗ ${slug}: kein Bild für „${override}"`);
      continue;
    }
    const fmFile = await downloadAndProcessImage(slug, selection.image.downloadUrl, { crop: selection.crop });
    const imageYaml = stringify(
      {
        image: {
          file: fmFile,
          alt: selection.image.alt,
          caption: selection.image.caption,
          kind: 'symbol',
          credit: { ...selection.image.credit, retrievedAt: nowIso },
        },
      },
      { lineWidth: 0 },
    ).trimEnd();
    const updated = image
      ? raw.replace(/\nimage:\r?\n(?:[ \t]+.*\r?\n)+/, `\n${imageYaml}\n`)
      : raw.replace(/\r?\n---\r?\n/, `\n${imageYaml}\n---\n`);
    if (updated === raw) throw new Error(`${slug}: image-Block nicht ersetzbar`);
    writeFileSync(path, updated, 'utf8');
    console.log(`✓ ${slug}: neues Bild ${selection.fileTitle}`);
    continue;
  }

  if (!image?.credit?.sourceUrl?.startsWith('https://commons.wikimedia.org/')) continue;
  if (image.credit.author && image.alt && norm(image.credit.author) === norm(image.alt)) {
    console.warn(`! ${slug}: Urheber = abgebildete Entität („${image.alt}") — Lizenz prüfen`);
  }
  if (!image.caption?.endsWith('(Ausschnitt)')) continue;

  const fileTitle = decodeURIComponent(new URL(image.credit.sourceUrl).pathname.replace(/^\/wiki\/File:/, ''));
  const [page] = await commonsFileInfo(fileTitle);
  const info = page?.imageinfo?.[0];
  const url = info?.thumburl ?? info?.url;
  if (!url) {
    console.error(`✗ ${slug}: Datei ${fileTitle} nicht abrufbar`);
    continue;
  }
  try {
    await downloadAndProcessImage(slug, url, { crop: true });
    console.log(`↻ ${slug}: neu gerendert (${fileTitle})`);
  } catch (error) {
    console.error(`✗ ${slug}: ${(error as Error).message}`);
  }
}
