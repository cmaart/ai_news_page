/**
 * Bild-Backfill für Bestandsartikel ohne Bild (PLAN.md E60).
 *
 * Nimmt die neuesten gelisteten Artikel ohne Bild, holt mit EINEM Haiku-Call
 * imageHints (entity/scene) für alle und sucht dann regelbasiert wie die
 * Pipeline (Wikipedia-Hauptbild → Commons-Symbolfoto). Bild-YAML wird textuell
 * vor das Frontmatter-Ende gesetzt (restliches Frontmatter byte-identisch).
 *
 * Aufruf: npx tsx scripts/ai-news/backfill-image-hints.ts [--limit 40]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import matter from 'gray-matter';
import { stringify } from 'yaml';
import { ARTICLES_DIR } from './article.ts';
import { suggestImageHints } from './claude.ts';
import { selectCommonsImage } from './commons.ts';
import { downloadAndProcessImage } from './image.ts';

const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg > 0 ? Number(process.argv[limitArg + 1]) : 40;
const nowIso = new Date().toISOString();

const candidates = readdirSync(ARTICLES_DIR)
  .filter((f) => f.endsWith('.mdx'))
  .map((f) => {
    const raw = readFileSync(join(ARTICLES_DIR, f), 'utf8');
    const data = matter(raw).data as Record<string, unknown>;
    return { slug: f.replace(/\.mdx$/, ''), raw, data };
  })
  .filter(({ data }) => data.status === 'published' || data.status === 'corrected')
  .sort((a, b) => new Date(String(b.data.publishedAt)).getTime() - new Date(String(a.data.publishedAt)).getTime())
  .slice(0, LIMIT)
  .filter(({ data }) => !data.image);

console.log(`${candidates.length} der neuesten ${LIMIT} Artikel ohne Bild.`);
const hints = await suggestImageHints(
  candidates.map(({ slug, data }) => ({ slug, title: String(data.title), description: String(data.description) })),
);
const hintBySlug = new Map(hints.map((h) => [h.slug, h]));

let applied = 0;
for (const { slug, raw, data } of candidates) {
  const hint = hintBySlug.get(slug);
  const selection = await selectCommonsImage(
    { title: String(data.title), description: String(data.description) },
    hint ? { entity: hint.entity ?? null, scene: hint.scene ?? null } : null,
  );
  if (!selection) {
    console.log(`— ${slug}: kein Bild (${JSON.stringify(hint ?? null)})`);
    continue;
  }
  try {
    const file = await downloadAndProcessImage(slug, selection.image.downloadUrl, { crop: selection.crop });
    const imageYaml = stringify(
      {
        image: {
          file,
          alt: selection.image.alt,
          caption: selection.image.caption,
          kind: 'symbol',
          credit: { ...selection.image.credit, retrievedAt: nowIso },
        },
      },
      { lineWidth: 0 },
    ).trimEnd();
    const updated = raw.replace(/\r?\n---\r?\n/, `\n${imageYaml}\n---\n`);
    if (updated === raw) throw new Error('Frontmatter-Ende nicht gefunden');
    writeFileSync(join(ARTICLES_DIR, `${slug}.mdx`), updated, 'utf8');
    console.log(`✓ ${slug}: ${selection.match} ${selection.fileTitle}`);
    applied += 1;
  } catch (error) {
    console.error(`✗ ${slug}: ${(error as Error).message}`);
  }
}
console.log(`\nFertig: ${applied}/${candidates.length} Bilder ergänzt.`);
