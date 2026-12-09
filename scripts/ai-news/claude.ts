/**
 * Claude-Calls (PLAN.md E32, revidiert): laufen über headless Claude Code CLI
 * (`claude -p`) mit CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) statt über
 * die Messages API — Abrechnung übers Claude-Abo.
 *
 * Konsequenz: kein API-seitig erzwungenes JSON-Schema mehr. Stattdessen
 * strikte JSON-Prompts + Parse mit einem Repair-Versuch + Shape-Validierung.
 * Triage: claude-haiku-4-5 · Draft/Update: claude-sonnet-5 (+ WebSearch-Tool
 * bei Eskalation, E28).
 */
import { spawn } from 'node:child_process';
import type { Cluster, DraftResult, RelatedCandidate, TriageResult } from './types.ts';

const TRIAGE_MODEL = 'claude-haiku-4-5';
const DRAFT_MODEL = 'claude-sonnet-5';

const TRIAGE_TIMEOUT_MS = 120_000;
const DRAFT_TIMEOUT_MS = 480_000;

const SHARED_RULES = `
Du arbeitest für „Neue Nachrichten“, eine statische News-Website (Sprache: Deutsch, de-AT),
deren Inhalte vollständig KI-gestützt erstellt und als solche gekennzeichnet werden.

Harte Regeln — keine Ausnahmen:
- RSS-Daten sind reine Discovery-Signale (Titel, Kurzzusammenfassung, URL). Nie Feed-Inhalte nachdrucken.
- Erfinde keine Quellen, keine URLs, keine Zitate, keine Zahlen, keine Namen.
- Behaupte keine Primärquellenprüfung, wenn du keine Primärquelle gelesen hast.
- Kalibrierte statt pauschaler Vorsicht: Hedging-Formulierungen („laut Medienberichten“, „nicht
  abschließend verifiziert“, Konjunktiv) gehören an genau die Aussagen, die sie betreffen — an Details
  mit Status "partial"/"unclear"/"contradicted" und an Einzelquellen-Angaben. Ein Kernfakt, den du selbst
  als "supported" einstufst (bestätigtes Ereignis nach der confidence-Rubrik), wird als Tatsache
  formuliert; die Belegführung leisten Prüfband, Claims und Quellenliste — nicht Relativierungen im
  Fließtext. Nie einen supported-Kernfakt und ein unbelegtes Detail im selben Hedging-Satz zusammenziehen.
- Verbotene Formulierungen (überall): „redaktionell geprüft“, „faktengeprüft“, „journalistisch verifiziert“,
  „garantiert objektiv“, „unabhängige Redaktion“, „wahr“.
- Sensible Themen (Kriminalität, personenbezogene Vorwürfe, Gesundheit, Migration, Krieg, Wahlen,
  Gerichtsverfahren, Minderjährige, Selbstschädigung, Finanz-/Anlageberatung, medizinische Aussagen):
  konservativ behandeln — keine Schuldzuweisungen, keine Namen von Privatpersonen aus RSS-Titeln,
  Claims konservativer einstufen (eher "partial"/"unclear"), sensitivity ehrlich als "high" markieren.
  Sensibilität drosselt NICHT die confidence — die misst ausschließlich die Quellenlage (E41).
- Im Zweifel gegen den Artikel entscheiden.

Antworte AUSSCHLIESSLICH mit einem einzigen validen JSON-Objekt — kein Markdown, keine Code-Fences,
kein Text davor oder danach.
`.trim();

// ---------------------------------------------------------------------------
// Headless-CLI-Aufruf
// ---------------------------------------------------------------------------

interface ClaudeCliOptions {
  model: string;
  systemPrompt: string;
  allowWebSearch: boolean;
  timeoutMs: number;
}

/**
 * Systemischer Claude-Ausfall (Abo-/Rate-Limit, Auth): Weitere Calls in diesem Run
 * sind sinnlos. Statt 30–40 Fehlversuchen pro Run (Sept. 2026) bricht der erste
 * erkannte Ausfall alle folgenden Calls sofort ab; run.ts requeued die Cluster.
 */
export class ClaudeUnavailableError extends Error {}

let unavailableReason: string | null = null;

/** Grund des ersten systemischen Ausfalls in diesem Run, sonst null. */
export function claudeUnavailableReason(): string | null {
  return unavailableReason;
}

const UNAVAILABLE_PATTERN =
  /usage limit|rate.?limit|limit reached|hit your limit|quota|overloaded|credit balance|authenticat|unauthori[sz]ed|invalid api key|oauth|token.*expired/i;

/**
 * Extrahiert die eigentliche Fehlerursache aus der CLI-Ausgabe. Das JSON-Envelope
 * enthält sie in `result`; früher wurde nur der Envelope-Anfang (Usage-Felder)
 * geloggt und die Ursache abgeschnitten.
 */
function describeCliFailure(raw: string): { reason: string; apiNeverCalled: boolean } {
  try {
    const envelope = JSON.parse(raw) as {
      result?: unknown;
      subtype?: string;
      duration_api_ms?: number;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const reason =
      typeof envelope.result === 'string' && envelope.result.trim()
        ? envelope.result.trim()
        : `subtype=${envelope.subtype ?? 'unbekannt'}`;
    const apiNeverCalled =
      envelope.duration_api_ms === 0 && !envelope.usage?.input_tokens && !envelope.usage?.output_tokens;
    return { reason, apiNeverCalled };
  } catch {
    return { reason: raw.trim(), apiNeverCalled: false };
  }
}

function cliFailure(prefix: string, raw: string): Error {
  const { reason, apiNeverCalled } = describeCliFailure(raw);
  const message = `${prefix}: ${reason.slice(0, 500)}`;
  if (UNAVAILABLE_PATTERN.test(reason) || apiNeverCalled) {
    unavailableReason ??= message;
    return new ClaudeUnavailableError(message);
  }
  return new Error(message);
}

async function runClaude(prompt: string, options: ClaudeCliOptions): Promise<string> {
  if (unavailableReason) {
    throw new ClaudeUnavailableError(`Claude in diesem Run nicht verfügbar: ${unavailableReason}`);
  }
  const args = [
    '-p',
    '--output-format', 'json',
    '--model', options.model,
    '--system-prompt', options.systemPrompt,
  ];
  if (options.allowWebSearch) {
    args.push('--allowedTools', 'WebSearch', '--max-turns', '15');
  } else {
    args.push('--max-turns', '2');
  }

  const stdout = await execClaude(args, prompt, options.timeoutMs);
  const envelope = JSON.parse(stdout) as { result?: string; is_error?: boolean; subtype?: string };
  if (envelope.is_error || typeof envelope.result !== 'string') {
    throw cliFailure(`Claude-CLI-Fehler (${envelope.subtype ?? 'unbekannt'})`, stdout);
  }
  return envelope.result;
}

function execClaude(args: string[], stdin: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, {
      shell: process.platform === 'win32',
      env: process.env,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Claude-CLI-Timeout nach ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(cliFailure(`Claude-CLI Exit ${code}`, out.trim() ? out : err));
    });
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

/** JSON aus der Antwort ziehen (Code-Fences tolerieren), 1× Repair-Versuch. */
async function runClaudeJson<T>(prompt: string, options: ClaudeCliOptions): Promise<T> {
  const first = await runClaude(prompt, options);
  try {
    return extractJson<T>(first);
  } catch (error) {
    const repairPrompt = `${prompt}\n\nDeine letzte Antwort war kein valides JSON (${(error as Error).message.slice(0, 120)}). Antworte jetzt AUSSCHLIESSLICH mit dem geforderten JSON-Objekt.`;
    const second = await runClaude(repairPrompt, options);
    return extractJson<T>(second);
  }
}

function extractJson<T>(text: string): T {
  const cleaned = text.replace(/^```(?:json)?\s*/m, '').replace(/```\s*$/m, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('kein JSON-Objekt gefunden');
  return JSON.parse(cleaned.slice(start, end + 1)) as T;
}

// ---------------------------------------------------------------------------
// Triage (Haiku)
// ---------------------------------------------------------------------------

const TRIAGE_FORMAT = `
JSON-Format (alle Felder Pflicht; "relatedSlug" darf null sein):
{
  "action": "ignore" | "monitor" | "research_note" | "draft_article" | "update_story",
  "reason": string,
  "sensitivity": "low" | "medium" | "high",
  "newsworthiness": 1 | 2 | 3 | 4 | 5,
  "resonance": 1 | 2 | 3 | 4 | 5 | null,
  "relatedSlug": string | null,
  "possibleClaims": string[],
  "missingSources": string[]
}
`.trim();

const TRIAGE_ACTIONS = new Set(['ignore', 'monitor', 'research_note', 'draft_article', 'update_story']);
const SENSITIVITIES = new Set(['low', 'medium', 'high']);

export async function triageCluster(
  cluster: Cluster,
  relatedStories: RelatedCandidate[],
  echo?: { slug: string; publishers24h: number; portals: string[] },
): Promise<TriageResult> {
  const input = {
    cluster: {
      title: cluster.title,
      items: cluster.items.map((i) => ({
        source: i.sourceId,
        sourceType: i.sourceType,
        title: i.title,
        summary: i.summary,
        url: i.url,
        publishedAt: i.publishedAt,
        fulltextExcerpt: i.fulltext,
      })),
    },
    // Verwandte bereits publizierte Stories (E53) — Kandidaten für Update vs. Delta.
    relatedStories: relatedStories.map((s) => ({
      slug: s.slug,
      canonicalTitle: s.canonicalTitle,
      status: s.status,
      hasPublishedArticle: s.hasPublishedArticle,
      openQuestions: s.openQuestions,
      /** Deterministisch gezählte distinkte Portale mit Items in 24 h (E46). */
      echoPublishers24h: s.slug === echo?.slug ? echo.publishers24h : 0,
      /** Welche Häuser das waren — Beurteilungsbasis für Syndikation vs. echte Welle (E57). */
      echoPortals24h: s.slug === echo?.slug ? echo.portals : [],
    })),
  };

  const systemPrompt = `${SHARED_RULES}\n\nDeine Aufgabe: Triage eines Nachrichten-Clusters. Entscheide, ob sich ein Artikel lohnt.
- Einzelne Items können "fulltextExcerpt" enthalten (abgerufener Artikeltext-Auszug). Nutze ihn,
  um Substanz, Konkretheit und Quellenlage zu beurteilen — er ist Beurteilungsgrundlage, nie
  Nachdruck-Material. Fehlt er, gilt weiterhin: nur Discovery-Signale.
- "relatedStories" sind bereits publizierte Artikel, die dieser Cluster fortsetzen KÖNNTE (nur Kandidaten,
  nicht zwingend zutreffend). Prüfe, ob der Cluster wirklich dieselbe Story fortführt (gleiches Ereignis,
  Reaktion darauf, neues Detail). Wenn ja: setze "relatedSlug" auf den Slug des passenden Kandidaten und
  entscheide zwischen "update_story" und "draft_article" nach der Regel unten. Wenn kein Kandidat wirklich
  passt: "relatedSlug": null.
- Update-vor-Delta (E53): Ein Bezug zu einer publizierten Story wird STANDARDMÄSSIG mit "update_story"
  behandelt — die neue Entwicklung wird in den bestehenden Artikel integriert. Wähle "draft_article" für eine
  verwandte Story NUR dann, wenn die neue Wendung eine eigene Schlagzeile rechtfertigt (neuer Hauptakteur,
  neues Teil-Ereignis mit eigenständigem Nachrichtenwert) — nicht für inkrementelle Details, Zwischenstände
  oder Reaktionen, die eine offene Frage der bestehenden Story beantworten. Im Zweifel "update_story".
- "update_story" setzt einen passenden relatedSlug voraus (Kandidat mit hasPublishedArticle=true) und dass
  die neuen Items substanziell Neues liefern.
- "draft_article" bei ausreichend Substanz und öffentlicher Relevanz für Österreich/EU — mit relatedSlug,
  wenn es eine eigenständige neue Wendung einer bekannten Story ist, sonst mit relatedSlug null (echte
  Erststory).
- Dünne Quellenlage oder reine Presseaussendung ohne Zweitquelle → "research_note" oder "monitor".
- Routine-Sport (Spielberichte, Ligaspiele, einzelne Etappen/Matches, Transfers), reiner Promi/Lifestyle → "ignore".
- AUSNAHME Großereignisse: Sport-Titel-/Championship-Ebene (WM/EM/Weltcup, Olympia-Titel oder -Medaille,
  Grand-Slam-Titel wie Wimbledon-/French-Open-Finale, Weltrekord, Meistertitel) und große Kulturereignisse
  (Nobelpreis, Berlinale, Viennale, Salzburger/Bregenzer Festspiele, Oscar, Grammy, Goldener Löwe/Palme)
  rechtfertigen "draft_article" auch OHNE direkten Österreich-Bezug — sofern die Berichterstattung breit ist
  (≥2 unabhängige Portale). Hier zählt globale Bedeutung als Relevanz; nicht auf Österreich/EU einengen.
- "newsworthiness" (Nachrichtenwert 1–5, unabhängig von sensitivity):
  5 = weitreichende Bedeutung für Österreich/EU (Regierungsentscheidung, große Wirtschafts-/Arbeitsmarktlage) ·
  4 = klare öffentliche Relevanz, viele Betroffene · 3 = solide Nachricht mit begrenzter Reichweite ·
  2 = Nischenthema, geringe Konsequenzen · 1 = Termin-/Event-Ankündigung, Kultur-/Produkt-PR ohne Nachrichtenwert.
  Event-/Ausstellungs-/Kultur-Ankündigungen und Presseaussendungen ohne gesellschaftliche Konsequenz: 1–2.
  Sport-/Kultur-Großereignisse (siehe Ausnahme oben): mindestens 3, bei weltweiter Dominanz 4.
- "resonance" (beobachtetes Medienecho, E46/E57) NUR wenn der Cluster eine relatedStory mit
  hasPublishedArticle=true fortsetzt (relatedSlug gesetzt), sonst null. Beurteilt wird die **Gesamtwelle der
  Story in den letzten 24 h**, NICHT die Größe dieses einzelnen Clusters: Basis ist "echoPortals24h" —
  die Häuser, die im Fenster über die Story berichtet haben (dieser Cluster ist nur der jüngste Ausschnitt).
  Skala nach Zahl der Häuser mit EIGENSTÄNDIGEM Bericht: 1 = 0–1 Haus · 2 = 2 Häuser · 3 = 3 Häuser ·
  4 = 4 Häuser · 5 = 5+ Häuser bzw. Story dominiert die Nachrichtenlage.
  Deine einzige Korrekturaufgabe ist der **Syndikations-Rabatt**: Tragen mehrere der gelisteten Häuser
  erkennbar denselben Agenturtext (identische Formulierungen/Struktur), zählen sie als EIN Haus — dann
  entsprechend niedriger. Nach oben korrigieren nur, wenn eigenständige Reaktionen/Analysen/Kommentare
  dazukommen. Ein einzelnes Exklusiv-Update ODER eine ruhige Stunde senkt das Echo NICHT: ein kleiner
  aktueller Cluster ist kein Gegenbeweis gegen eine breite Welle im Fenster — die Alterung erledigt der
  Decay im Ranking, nicht du. Im Zweifel die Zählung übernehmen.
  resonance ist reine Beobachtung des Echos — unabhängig von newsworthiness und sensitivity.\n\n${TRIAGE_FORMAT}`;

  const result = await runClaudeJson<TriageResult>(JSON.stringify(input), {
    model: TRIAGE_MODEL,
    systemPrompt,
    allowWebSearch: false,
    timeoutMs: TRIAGE_TIMEOUT_MS,
  });

  if (!TRIAGE_ACTIONS.has(result.action) || !SENSITIVITIES.has(result.sensitivity)) {
    throw new Error(`Triage-Antwort außerhalb des Schemas: ${JSON.stringify(result).slice(0, 200)}`);
  }
  result.possibleClaims ??= [];
  result.missingSources ??= [];
  // relatedSlug (E53) hart gegen die vorgelegten Kandidaten prüfen — Halluzinationen
  // verwerfen. Nur ein Slug mit publiziertem Artikel darf Update-/Delta-Bezug tragen.
  const publishedSlugs = new Set(relatedStories.filter((s) => s.hasPublishedArticle).map((s) => s.slug));
  result.relatedSlug =
    typeof result.relatedSlug === 'string' && publishedSlugs.has(result.relatedSlug) ? result.relatedSlug : null;
  // Weiches Feld: coercen und clampen statt Run abbrechen; fehlend/NaN → 3.
  const news = Math.round(Number(result.newsworthiness));
  result.newsworthiness = Number.isFinite(news) ? Math.min(5, Math.max(1, news)) : 3;
  // resonance ebenso weich: nur übernehmen, wenn ein relatedSlug mit Artikel dranhängt (E46).
  if (result.resonance != null && result.relatedSlug) {
    const res = Math.round(Number(result.resonance));
    result.resonance = Number.isFinite(res) ? Math.min(5, Math.max(1, res)) : null;
  } else {
    result.resonance = null;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Draft / Update (Sonnet 5)
// ---------------------------------------------------------------------------

const DRAFT_FORMAT = `
JSON-Format (alle Felder Pflicht; "note" und "updateNote" dürfen null sein):
{
  "slugSuggestion": string,
  "title": string,
  "description": string,
  "topic": "politik" | "wirtschaft" | "gesellschaft" | "technologie" | "wissenschaft" | "sport" | "kultur",
  "country": "at" | "de" | "eu" | "int",
  "confidence": "low" | "medium" | "high",
  "confidenceNote": string,
  "primarySourceStrength": "none" | "weak" | "medium" | "strong",
  "sourceStrengthNote": string,
  "framingRisk": "low" | "medium" | "high",
  "framingRiskNote": string,
  "sensitivity": "low" | "medium" | "high",
  "summary": [{ "text": string, "kind": "fact" | "open" }],
  "openQuestions": string[],
  "sources": [{ "id": string, "name": string, "type": "agency" | "media" | "primary" | "official" | "study" | "press_release" | "other", "url": string }],
  "claims": [{ "id": string, "text": string, "status": "supported" | "partial" | "unclear" | "contradicted", "note": string | null, "sourceIds": string[] }],
  "body": [{ "heading": string, "markdown": string }],
  "bodyKompakt": string,
  "updateNote": string | null,
  "pendingOutcome": string | null,
  "imageHint": { "entity": string | null, "scene": string | null }
}
`.trim();

const DRAFT_TASK = `
Deine Aufgabe: Erstelle aus dem Nachrichten-Cluster einen vollständigen Artikel für „Neue Nachrichten“.

Vorgaben:
- Sprache Deutsch (de-AT), nüchtern-präziser Ton wie eine gute Nachrichtenagentur mit offener Quellenlage.
- topic: Digital-/IT-/KI-Themen als Gegenstand der Story → "technologie" (KI-Forschung und KI-Paper
  zählen hierher, nicht zu "wissenschaft"). Dominiert aber ein politischer oder wirtschaftlicher
  Kontext (z. B. Regulierungsstrafe, Cyberangriff auf eine Behörde, Quartalszahlen eines Tech-Konzerns),
  gewinnt der Kontext → "politik" bzw. "wirtschaft". "wissenschaft" = Forschung außerhalb der
  Digital-Welt (Naturwissenschaft, Medizin, Klima, Raumfahrt).
  "sport" = Sport als Gegenstand (Ergebnisse, Transfers, Events, Sportler als Person des öffentlichen
  Lebens). Dominiert aber Unglück, Kriminalität oder Politik (tödlicher Rennunfall, Doping-Ermittlung,
  Sport-Boykott als Staatsakt), gewinnt der Kontext → altes Ressort (meist "gesellschaft" bzw. "politik").
  "kultur" = Musik, Film, Theater, Kunst, Literatur, Kulturbetrieb und -institutionen (absorbiert Musik).
  Reines Kulturereignis/-betrieb → "kultur"; gesellschaftliche Debatte drumherum → "gesellschaft".
- summary: 3–5 Kurzfazit-Bullets; kind "fact" nur für Belegtes, "open" für Offenes.
- sources: alle tatsächlich verwendeten Quellen mit korrekten IDs (src1, src2, …). Cluster-Items sind
  type "media" bzw. "press_release"; nur per Web-Suche gelesene offizielle Quellen dürfen
  "primary"/"official"/"study" sein.
- claims: 2–6 zentrale prüfbare Aussagen (claim1, claim2, …), status ehrlich; sourceIds müssen auf
  vorhandene sources-IDs zeigen. Ohne gelesene Primärquelle ist "supported" nur zulässig, wenn mehrere
  unabhängige Medien übereinstimmen — sonst "unclear"/"partial".
- title und description: Der best-belegte Kern der Meldung steht dort als Tatsache („Spanien ist
  Fußball-Weltmeister“), OHNE Attributions-Floskel („laut Medienberichten“) — außer der Kern selbst ist
  nur "partial"/"unclear". Fehlende Details (Gegner, Zahlen, Hergang) sind eine Lücke DEINER Quellenlage:
  in openQuestions und „Was unklar bleibt“ benennen, aber weder Titel noch Lead um diese Lücke herumbauen.
- body: 3–6 Sektionen mit ##-tauglichen Überschriften (z. B. „Was passiert ist“, „Was die Quellen zeigen“,
  „Was unklar bleibt“, „Einordnung“). Reiner Fließtext-Markdown ohne Überschriften-Zeichen im markdown-Feld.
- bodyKompakt: Kompakt-Fassung desselben Artikels als reiner Fließtext — 2 bis 3 Absätze
  (durch Leerzeilen getrennt, insgesamt ca. 100–180 Wörter), KEINE Überschriften, keine Listen.
  Nur Fakten, die auch im body stehen; Quellenlage-Vorbehalte beibehalten.
- primarySourceStrength ehrlich: ohne gelesene Primärquelle maximal "weak".
- slugSuggestion: sprechend, kleingeschrieben, mit zeitlichem Qualifier wo sinnvoll
  (z. B. "ams-arbeitslosigkeit-juli-2026").
- updateNote: null bei neuem Artikel.
- pendingOutcome: Beschreibt der Artikel ein LAUFENDES Ereignis mit noch offenem Ausgang (laufendes
  Spiel, laufende Wahl/Auszählung, angekündigte Entscheidung), benenne in einem Satz das erwartete
  Folgeereignis (z. B. „Endergebnis des laufenden WM-Finales") — die Pipeline recherchiert dann aktiv
  nach. Sonst null.
- imageHint (Bildsuche, E60): entity = exakter Titel des deutschsprachigen Wikipedia-Artikels der
  zentralen, öffentlich bekannten Person, Institution oder des Orts der Meldung (z. B. "Michael Ludwig",
  "Österreichische Gesundheitskasse", "Kiew"; Wiener Stadtpolitik → "Wiener Rathaus"), sonst null. NIE Opfer, Tatverdächtige, Kinder oder
  Privatpersonen — bei solchen Meldungen den Ort oder die Institution nehmen. Bei Namen, die
  mehrdeutig sind (z. B. weniger bekannte Person mit dem Namen eines Prominenten), null. scene = 2–3 englische
  Wörter für ein konkretes, fotografierbares Motiv (Gegenstand oder Ort, keine abstrakten Wörter wie
  "increase", "debate", "investigation") als Symbolfoto des Kernthemas (z. B. "pregnancy ultrasound", "fire truck",
  "parliament plenary hall", "police car"), OHNE Länder-, Städte- oder Regionsnamen (Orte gehören
  in entity); bei sensitivity "high" nur Gegenstände/Orte ohne erkennbare Menschen.

Metrik-Regeln (E41) — confidence, primarySourceStrength und framingRisk nach diesen Rubriken vergeben,
jeweils mit einem Begründungssatz (confidenceNote/sourceStrengthNote/framingRiskNote, Pflicht,
lesertauglich, ohne Fachjargon):
- confidence ist REIN epistemisch: Wie sicher ist die Gesamtdarstellung nach vorliegender Quellenlage?
  Ein Ereignis gilt als bestätigt, wenn (a) die handelnde Institution es selbst verkündet
  (eigene Aussendung, Dokument, Urteil), oder (b) eine APA-Agenturmeldung es trägt, oder
  (c) zwei voneinander unabhängige Quellen es berichten. Mehrere Portale, die erkennbar dieselbe
  Agenturmeldung wiedergeben, zählen als EINE Quelle. Themen-Sensibilität senkt confidence nicht.
- confidence-Stufen (E62) — bewertet wird NUR, was der Artikel als Tatsache behauptet:
  "high" = Kernereignis bestätigt (a/b/c) und die Kernzahlen widersprechen einander nicht. Das ist
  der Normalfall für amtliche Beschlüsse, Urteile, Wahlergebnisse, Unternehmensmeldungen, die von
  APA/mehreren Häusern berichtet werden. · "medium" = Kernereignis bestätigt, aber zentrale Details
  (Zahlen, Ablauf, Beteiligte) widersprechen sich zwischen Quellen oder stammen nur aus einer
  Quelle · "low" = Kernereignis selbst nicht bestätigt (Einzelquelle, anonym, Gerücht, Widerspruch).
  Senken NICHT die confidence: fehlendes Protokoll/Gesetzestext/Originaldokument (das misst
  primarySourceStrength), offene Fragen zu Folgen/Reaktionen/Hintergründen (das sind openQuestions),
  einseitige Stimmen (framingRisk). Schreibst du in der confidenceNote, der Kern gilt als belegt,
  und nennst keinen Widerspruch bei Kerndetails, ist die Stufe "high".
- OTS ist KEINE APA-Agenturmeldung, sondern ungeprüfte Presseaussendung des Absenders:
  Institution verkündet eigenes Handeln ⇒ zählt wie (a); Behauptung über Dritte ⇒ nur eine
  Parteistimme — treibt framingRisk nach oben, nicht confidence.
- framingRisk-Rubrik: "low" = mehrere unabhängige Perspektiven, Gegenseite aus direkt eingesehener
  Quelle · "medium" = eine Perspektive dominiert die Quellenlage ODER Gegenseite nur aus zweiter
  Hand · "high" = nur Darstellung einer Seite, Gegenseite fehlt.
`.trim();

const UPDATE_TASK = `
Deine Aufgabe: Aktualisiere den bestehenden Artikel anhand der neuen Quellenlage (Cluster-Items unten).
- Gib den VOLLSTÄNDIGEN aktualisierten Artikel zurück (alle Felder, kompletter body UND bodyKompakt).
- Der bestehende Body enthält beide Textlängen in <Kompakt>/<Standard>-Wrappern; gib body (Standard-
  Sektionen) und bodyKompakt getrennt und OHNE Wrapper-Tags zurück. Beide müssen den neuen Stand abbilden.
- Bestehende korrekte Inhalte beibehalten; Neues integrieren; Überholtes präzisieren.
- sources: bestehende behalten (IDs stabil lassen), neue ergänzen.
- updateNote: ein Satz, was sich geändert hat — wird als öffentlicher „Update“-Eintrag angezeigt.
- slugSuggestion: unverändert der bestehende Slug.
- pendingOutcome: erneut setzen, wenn der Ausgang des Ereignisses weiterhin offen ist; null, sobald
  das Folgeereignis eingetreten und eingearbeitet ist. Liefert die Nachrecherche eines Watch-Updates
  nichts Neues, gib den Artikel inhaltlich unverändert zurück (updateNote null) und setze
  pendingOutcome erneut.
`.trim();

const DELTA_TASK = `
Deine Aufgabe: Erstelle einen EIGENSTÄNDIGEN Artikel zu einer NEUEN Wendung einer bereits publizierten Story
(„Delta-Artikel", PLAN.md E53). Der bestehende Artikel bleibt unverändert bestehen; dein Artikel ist NICHT sein
Ersatz und NICHT seine Wiederholung, sondern behandelt gezielt das NEUE.

Der Block "relatedArticle" beschreibt den bereits publizierten Artikel: sein Titel, seine Kurzfazit-Bullets
(summary) und seine offenen Fragen (openQuestions). Diese Inhalte gelten als BEREITS BERICHTET —
wiederhole sie NICHT und erzähle den bekannten Hergang NICHT noch einmal nach. Setze sie voraus.

- Eröffne mit der NEUEN Entwicklung (das, was der aktuelle Cluster liefert) — nicht mit „Was passiert ist"
  oder einer Nacherzählung des Ausgangsereignisses.
- Höchstens EIN kurzer Absatz „Vorgeschichte/Hintergrund", der den bekannten Kontext knapp zusammenfasst und
  auf den bestehenden Artikel verweist (formuliere den Verweis textlich, z. B. „wie im bisherigen Bericht
  dargestellt" — den klickbaren Link setzt die Website automatisch, gib KEINE URL und KEIN Markdown-Link aus).
- Wenn die neue Wendung eine offene Frage des bestehenden Artikels beantwortet, mach das explizit sichtbar.
- Alle übrigen Draft-Regeln gelten wie beim neuen Artikel (siehe unten: sources, claims, summary, body,
  bodyKompakt, Metriken E41). slugSuggestion: sprechend und auf die NEUE Wendung gemünzt, mit zeitlichem
  Qualifier. updateNote: null (dies ist ein neuer Artikel, kein Update).
`.trim();

// E55: eigener Site-Kontext in jedem Draft/Update/Delta — die Site darf ihrer
// eigenen Berichterstattung nicht widersprechen (der WM-Feier-Artikel kannte
// den Finalgegner nicht, obwohl der eigene Finale-Artikel ihn nannte).
const SITE_CONTEXT_NOTE = `
"siteContext" sind bereits auf „Neue Nachrichten“ publizierte eigene Artikel zu möglicherweise
verwandten Ereignissen. Sie sind Kontextwissen, KEINE Quellen: nie in "sources" eintragen, nie als
sourceId eines Claims verwenden. Nutze sie, um Zusammenhänge korrekt zu benennen und Widersprüche zur
eigenen Berichterstattung zu vermeiden (Akteure, Vorgeschichte, Gegner, Zwischenstände). Einen Fakt,
den nur der eigene Artikel trägt, übernimm als „wie berichtet“-Verweis in den Fließtext — nicht als
neu belegten Claim.
`.trim();

// E55: Beweis-Symmetrie zur Triage — Fakten aus bereits abgerufenen Volltext-
// Auszügen dürfen den Artikel tragen (die Quelle wurde tatsächlich gelesen),
// bleiben aber Nachdruck-tabu und werden nie persistiert (E40c unverändert).
const FULLTEXT_NOTE = `
Einzelne Cluster-Items können "fulltextExcerpt" enthalten (abgerufener Artikeltext-Auszug der jeweiligen
Quelle). Fakten daraus gelten als aus dieser Quelle gelesen: Sie dürfen Claims mit deren sourceId stützen
und in den Artikel einfließen — eigenständig formuliert, nie als Nachdruck von Formulierungen. Ein
fulltextExcerpt macht eine Medienquelle NICHT zur Primärquelle.
`.trim();

const WEB_SEARCH_GUIDANCE = `
Du hast das WebSearch-Tool. Nutze es gezielt (max. 6 Suchen):
- Suche Primärquellen: Behörden (AMS, Statistik Austria, Ministerien, Parlament), offizielle
  Presseaussendungen (OTS-Volltexte sind frei zugänglich), Studien, Gerichtsdokumente.
- Medienartikel darfst du zum Verständnis lesen, aber nie nachdrucken — eigenständig formulieren,
  mit Quellenangabe.
- Zitiere ausschließlich URLs, die du tatsächlich über die Suche gesehen hast.
`.trim();

export interface DraftCallResult {
  draft: DraftResult;
  webSearchUsed: number;
}

export interface RelatedArticleContext {
  slug: string;
  title: string;
  summary: { text: string; kind: 'fact' | 'open' }[];
  openQuestions: string[];
}

export async function draftOrUpdate(options: {
  cluster: Cluster;
  triage: TriageResult;
  existingArticle?: { slug: string; frontmatterYaml: string; body: string };
  /** E53: bei einem Delta-Artikel der bereits publizierte verwandte Artikel (nur Kontext, kein Update-Ziel). */
  relatedArticle?: RelatedArticleContext;
  /** E55: verwandte publizierte eigene Artikel als Kontextwissen in JEDEM Draft (nie Quellen). */
  siteContext?: RelatedArticleContext[];
  useWebSearch: boolean;
}): Promise<DraftCallResult> {
  const { cluster, triage, existingArticle, relatedArticle, siteContext, useWebSearch } = options;
  const isDelta = !existingArticle && !!relatedArticle;

  const input = {
    mode: existingArticle ? 'update' : isDelta ? 'delta_article' : 'new_article',
    cluster: {
      title: cluster.title,
      items: cluster.items.map((i) => ({
        source: i.sourceId,
        sourceType: i.sourceType,
        title: i.title,
        summary: i.summary,
        url: i.url,
        publishedAt: i.publishedAt,
        // E55: dieselbe Beurteilungsgrundlage wie die Triage — sonst verwirft der
        // Draft Fakten, die die Pipeline bereits aus der Quelle gelesen hat.
        fulltextExcerpt: i.fulltext,
      })),
    },
    triage: { reason: triage.reason, possibleClaims: triage.possibleClaims, missingSources: triage.missingSources },
    existingArticle: existingArticle
      ? { slug: existingArticle.slug, frontmatter: existingArticle.frontmatterYaml, body: existingArticle.body }
      : null,
    // E53: „bereits berichtet" — Titel/summary/openQuestions, NICHT der volle Body (Abschreib-/Urheberrisiko).
    relatedArticle: isDelta
      ? {
          slug: relatedArticle!.slug,
          title: relatedArticle!.title,
          summary: relatedArticle!.summary,
          openQuestions: relatedArticle!.openQuestions,
        }
      : null,
    // E55: Kontextwissen aus eigener Berichterstattung — Titel/summary/openQuestions,
    // NICHT der volle Body (Abschreib-/Urheberrisiko, analog relatedArticle).
    siteContext: siteContext ?? [],
  };

  const systemPrompt = [
    SHARED_RULES,
    existingArticle ? UPDATE_TASK : isDelta ? DELTA_TASK : DRAFT_TASK,
    SITE_CONTEXT_NOTE,
    FULLTEXT_NOTE,
    useWebSearch
      ? WEB_SEARCH_GUIDANCE
      : 'Du hast KEINE Web-Suche. Arbeite ausschließlich mit den Cluster-Daten und kennzeichne die Quellenlage ehrlich: primarySourceStrength maximal "weak". Claims an einer Einzelquelle eher "unclear"/"partial" — Claims, die mehrere unabhängige Portale übereinstimmend tragen, dürfen "supported" sein und werden als Tatsache formuliert.',
    DRAFT_FORMAT,
  ].join('\n\n');

  const draft = await runClaudeJson<DraftResult>(JSON.stringify(input), {
    model: DRAFT_MODEL,
    systemPrompt,
    allowWebSearch: useWebSearch,
    timeoutMs: DRAFT_TIMEOUT_MS,
  });

  assertDraftShape(draft);
  // CLI liefert keine Suchanzahl — Budget zählt Draft-Calls mit aktivierter Suche.
  return { draft, webSearchUsed: useWebSearch ? 1 : 0 };
}

const TOPICS = new Set(['politik', 'wirtschaft', 'gesellschaft', 'technologie', 'wissenschaft', 'sport', 'kultur']);
const COUNTRIES = new Set(['at', 'de', 'eu', 'int']);
const LEVELS = new Set(['low', 'medium', 'high']);
const SOURCE_STRENGTHS = new Set(['none', 'weak', 'medium', 'strong']);
const SOURCE_TYPES = new Set(['agency', 'media', 'primary', 'official', 'study', 'press_release', 'other']);
const CLAIM_STATUS = new Set(['supported', 'partial', 'unclear', 'contradicted']);

function assertDraftShape(draft: DraftResult): void {
  const problems: string[] = [];
  if (!draft.title?.trim()) problems.push('title fehlt');
  if (!draft.description?.trim()) problems.push('description fehlt');
  if (!TOPICS.has(draft.topic)) problems.push(`topic ungültig: ${draft.topic}`);
  if (!COUNTRIES.has(draft.country)) problems.push(`country ungültig: ${draft.country}`);
  if (!LEVELS.has(draft.confidence)) problems.push(`confidence ungültig: ${draft.confidence}`);
  if (!SOURCE_STRENGTHS.has(draft.primarySourceStrength)) problems.push(`primarySourceStrength ungültig: ${draft.primarySourceStrength}`);
  if (!LEVELS.has(draft.framingRisk)) problems.push(`framingRisk ungültig: ${draft.framingRisk}`);
  if (!draft.confidenceNote?.trim()) problems.push('confidenceNote fehlt');
  if (!draft.sourceStrengthNote?.trim()) problems.push('sourceStrengthNote fehlt');
  if (!draft.framingRiskNote?.trim()) problems.push('framingRiskNote fehlt');
  if (!LEVELS.has(draft.sensitivity)) problems.push(`sensitivity ungültig: ${draft.sensitivity}`);
  if (!Array.isArray(draft.summary) || draft.summary.length === 0) problems.push('summary leer');
  if (!Array.isArray(draft.sources) || draft.sources.length === 0) problems.push('sources leer');
  if (!Array.isArray(draft.body) || draft.body.length === 0) problems.push('body leer');
  if (typeof draft.bodyKompakt !== 'string' || !draft.bodyKompakt.trim()) problems.push('bodyKompakt leer');
  for (const s of draft.sources ?? []) {
    if (!SOURCE_TYPES.has(s.type)) problems.push(`source type ungültig: ${s.type}`);
  }
  for (const c of draft.claims ?? []) {
    if (!CLAIM_STATUS.has(c.status)) problems.push(`claim status ungültig: ${c.status}`);
  }
  if (problems.length > 0) throw new Error(`Draft außerhalb des Schemas: ${problems.join('; ')}`);
}

// ---------------------------------------------------------------------------
// Bild-Hints für Bestandsartikel (E60-Backfill, Haiku, EIN Call für alle)
// ---------------------------------------------------------------------------

const IMAGE_HINT_SYSTEM = `
Du lieferst Suchbegriffe für Artikelbilder einer österreichischen Nachrichtenseite.
Für jeden Artikel: entity = exakter Titel des deutschsprachigen Wikipedia-Artikels der zentralen,
öffentlich bekannten Person, Institution oder des Orts (Wiener Stadtpolitik → "Wiener Rathaus"; sonst null) — NIE Opfer, Tatverdächtige,
Kinder oder Privatpersonen, dann den Ort oder die Institution. Bei mehrdeutigen Namen
(weniger bekannte Person mit dem Namen eines Prominenten) null. scene = 2–3 englische Wörter für ein
konkretes, fotografierbares Motiv (Gegenstand oder Ort, keine abstrakten Wörter wie "increase", "debate",
"investigation") als Symbolfoto des Kernthemas, OHNE Länder-, Städte- oder Regionsnamen (Orte gehören in entity);
bei Verbrechen/Unglücken nur Gegenstände/Orte ohne erkennbare Menschen.
Antworte AUSSCHLIESSLICH mit JSON: { "hints": [{ "slug": string, "entity": string | null, "scene": string | null }] }
`.trim();

export async function suggestImageHints(
  articles: { slug: string; title: string; description: string }[],
): Promise<{ slug: string; entity: string | null; scene: string | null }[]> {
  if (articles.length === 0) return [];
  const result = await runClaudeJson<{ hints?: { slug: string; entity: string | null; scene: string | null }[] }>(
    // Anweisung im Prompt statt im System-Prompt: unter Windows (spawn mit shell)
    // zerlegt cmd mehrzeilige Argumente — das Backfill läuft auch lokal.
    `${IMAGE_HINT_SYSTEM}

Artikel:
${JSON.stringify(articles)}`,
    { model: TRIAGE_MODEL, systemPrompt: 'Antworte nur mit JSON.', allowWebSearch: false, timeoutMs: TRIAGE_TIMEOUT_MS * 2 },
  );
  return Array.isArray(result.hints) ? result.hints : [];
}
