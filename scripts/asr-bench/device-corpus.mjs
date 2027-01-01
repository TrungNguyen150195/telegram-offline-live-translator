/**
 * Device-podcast corpus class (issue #51 round 2 — AC-ASR-14 honest re-run input).
 *
 * The REAL device-podcast audio: 10 x 25 s clips of a German comedy/talk podcast
 * played on MacBook SPEAKERS and re-captured by the MacBook MIC (acoustic chain,
 * 16 kHz mono PCM16 wav) — real conversational speech + audience laughter, the
 * stand-in for true phone-mic far-field conditions.
 *
 * References: whisper-small auto-transcription DRAFTS, explicitly user-approved
 * as AUTO-GENERATED references for this round. They are COMMITTED HERE (round-1
 * convention: corpus.json embeds references; audio stays gitignored) together
 * with each wav's sha256, so the committed manifest stays deterministic and
 * regenerate-safe WITHOUT the local fixtures: this module is the single source
 * of the device-podcast clip metadata. When the local wavs exist, their
 * digests are RE-VERIFIED against the pins below (fail loudly on drift).
 *
 * Clips are 25 s windows, so references may start/end mid-sentence — that is
 * the capture chain, not a transcription bug.
 */
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, 'fixtures', 'device-podcast');

// sha256 of each 25 s wav, pinned at capture time (mirrors fixtures/device-podcast/sha256.txt).
const PINNED_DIGESTS = {
  'de-podcast-01': 'cc3615fd9048d23baede09f8e72acc066059a77306568cc370db6f292a790a44',
  'de-podcast-02': 'ccd328fac1b6f3f5d76341e4f419cadb683fe79d90a4884699cf1ef117f429c8',
  'de-podcast-03': '47bc7b3f3b2b81b04f39584404df9acc91816a2a62af289fd92d2c396794e30a',
  'de-podcast-04': '6792acc59134805786d122aa850f120f38ece7a0cd72c1ccca3b24f69541725e',
  'de-podcast-05': 'ae86c59a77ef909f26af265225d82c0c29c78d5880794e015d1a360166df852d',
  'de-podcast-06': '466fa94721462eaa630dbdf8ec06ee5a7ef0ee82c64a9d11c05b4047145d4838',
  'de-podcast-07': 'a999f4b04c980d9f2bf303215c19b9ba6672cdaaf964990b5b3e2b1229fcdb40',
  'de-podcast-08': '81ed99a97e1ca9b9928df25c0d776d39b8e6d5da7d49ee684ab12cbb12650291',
  'de-podcast-09': '0c4a6e2557aa61ea4fa29031738a60ee32d4a83fe50c0b66e8920a912c755a92',
  'de-podcast-10': '51c6cdaad19d9b35ea872df6023f73bf741dd3422b56cf3fd3c1271d377e66ed',
};

// whisper-small auto-draft references (user-approved AUTO-GENERATED references).
const REFERENCES = {
  'de-podcast-01':
    '"Die Schweizer sind sehr höflich." "Du wolltest nicht mal sagen, dass Berlin dreckig ist." "Nein, doch, dabei weiß das jeder." "Bei mir, es ist aus weiß jeder. Doch doch doch, Berlin ist, ne, ich finde Berlin nicht dreckig, es hat einfach Ecken, die dreckig sind,',
  'de-podcast-02':
    'dann auch. Im Chaos, aber dann hat es auch wieder Ecken, die ich gar nicht so dreckig finde, natürlich im Vergleich zu Zürich. Wobei ich ja sagen muss, ich bin ja auch ein Fan von diesem Entzorgungs-Warn, sage ich jetzt mal, in Zürich. Was heißt das? Das heißt, dass du zum Beispiel',
  'de-podcast-03':
    'Papier. Das ist ein großer Kulturschock für euch gewesen. Hier gibt es Bündelis. Was ist das? Genau, die Papiere bündeln, die Zeitungen bündeln, die Bündelis nach draußen stellen.',
  'de-podcast-04':
    'Da verpackt man die Zeitungen oder Karton und stellt das vor die Haustür. Und jede, also ich habe das auch, ein Entsorgungskalender. Ja. Und zum Beispiel am 23. Januar um 9 Uhr musst du die Karton- oder Papierbündel nachzusehen. Das war Karton- oder Papier, nicht Mischung.',
  'de-podcast-05':
    'Nein, überhaupt nicht, da kommt der Nachbar. Kommt die Polizei. Ja, wenn\'s hochkommt, ruft der Nachbar die Polizei an. Da haben wir schon unseren ersten Zuschauerkommentar. Janusz, möchtest du mal nach vorne auf die Bühne kommen? Ja. Was kannst du zu dem Thema sagen? Und zwar gestern habe ich Interviews gemacht auf der Strasse und dort habe ich etwas Deutliches erlebt,',
  'de-podcast-06':
    'erzählen möchte und zwar wenn wir die menschen fragen kann ich dir eine frage stellen sagen ganz viele nein ja kann passieren ungefähr 70 prozent der menschen sagen nein das sieht man in den videos natürlich nicht das kaufen wir nicht zu zeigen',
  'de-podcast-07':
    'Das kann etwas stressig sein. Und was ich jetzt hier in Zürich erlebt habe, das war so süß, weil, ja, genau die gleiche Menge von Menschen haben uns abgesagt, ja, aber sie haben es lieb gemacht. Sie haben gesagt, nein, ich kann mich nicht mehr leidigen. Ja, und das ist, das ist so herzlich, das ist so wunderschön.',
  'de-podcast-08':
    'Deutschland, die beliebte Aussage ist, ich frage, kann ich dir eine Frage stellen? Ungern. Passiert. Ja, das ist ein schönes Beispiel. Umgerne. Und hier ist es echt, nein, ich bin nicht so gerne vor der Kamera. Wäre es okay, wenn Sie mich nicht aufnehmen, aber danke.',
  'de-podcast-09':
    'Leute, wir kommen zum nächsten Thema, die Sicherheit. Es gibt viele Leute, die geschrieben haben, dass sie sich sehr sicher fühlen, nicht nur das, dass sie richtige Kulturschocks hatten. Julia aus Italien zum Beispiel, hat geschrieben, dass einzig Mal, dass sie mich zutiefst schockiert hat,',
  'de-podcast-10':
    'auf dem Weg zur Uni war. Da sah ich eine Gruppe von Kindern. Es müssen zehn bis 15 Kinder gewesen sein. Fünf oder sechs Jahre alt. Nicht älter. Hand in Hand sind sie mit reflektierenden Jacken. Alleine, irgendwo hingegangen. Wahrscheinlich in den Kindergarten oder in Grundschule. Ich wiederhole allein, ohne Begleitung. Sie hielten an der Ampel',
};

/**
 * The 10 device-podcast clips in the round-1 manifest shape (set 'device-podcast',
 * lang 'de'). Deterministic: fixed clip order 01..10, references + digests from
 * the committed constants above. If the local wavs exist, each digest is
 * re-verified (regenerate-safe AND drift-proof).
 */
export function devicePodcastClips() {
  const ids = Object.keys(REFERENCES).sort();
  if (ids.length !== 10) throw new Error(`device-podcast: expected 10 refs, got ${ids.length}`);
  return ids.map((id) => {
    const wav = `${id}.wav`;
    const path = join(FX, wav);
    if (existsSync(path)) {
      const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
      if (digest !== PINNED_DIGESTS[id]) {
        throw new Error(`device-podcast: sha256 drift for ${wav} — local file does not match the pinned manifest digest`);
      }
    }
    return {
      id,
      set: 'device-podcast',
      lang: 'de',
      source:
        'REAL device-podcast audio: German comedy/talk podcast played on MacBook speakers, re-captured by the MacBook mic (acoustic chain, 16 kHz mono PCM16, 25 s windows). Audio gitignored; digests pinned here.',
      fleursId: null,
      file: wav,
      reference: REFERENCES[id],
      werReference: REFERENCES[id],
    };
  });
}

// Direct invocation: verify the device class in isolation.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const clips = devicePodcastClips();
  const missing = clips.filter((c) => !existsSync(join(FX, c.file)));
  console.log(`device-podcast clips: ${clips.length} (digests verified)`);
  console.log(`local wavs present: ${10 - missing.length}/10${missing.length ? ` — missing: ${missing.map((c) => c.file).join(', ')}` : ''}`);
}
