/**
 * The AI layer. One provider interface, so the clinic code never names a model: Claude in
 * production (ANTHROPIC_API_KEY), a deterministic fake for tests and demos, or off. Every call
 * is logged in ai_usage (tokens, model, feature) for AI credits and the platform's own bill.
 *
 * Radiographs (FR-AIX-01, FR-IQC-01): the image is resized to the size the model reads at, so
 * the boxes it returns are in our pixels; we scale them back to the original image.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import sharp from 'sharp';
import { z } from 'zod/v4';
import type { Db } from '../db/pool.js';

export const FINDING_KINDS = ['caries', 'bone_loss', 'periapical_lesion', 'calculus', 'restoration', 'crown', 'root_canal', 'implant', 'missing'] as const;
export const QUALITY_CODES = ['cone_cut', 'missing_apices', 'overlap', 'overexposed', 'underexposed', 'wrong_side', 'motion', 'positioning'] as const;
export type FindingKind = typeof FINDING_KINDS[number];

export interface Box { x: number; y: number; w: number; h: number }
export interface AiFinding { kind: FindingKind; tooth: string | null; surfaces: string[]; box: Box; confidence: number; severity: 'initial' | 'moderate' | 'advanced' | null; note: string }
export interface QualityIssue { code: typeof QUALITY_CODES[number]; severity: 'minor' | 'retake'; note: string }
export interface RadiographRead { findings: AiFinding[]; quality: QualityIssue[]; model: string; inputTokens: number; outputTokens: number }

/** FR-SCR-02: the structured visit note drafted from the conversation. */
export interface NoteDraft {
  complaint: string; findings: string; procedures: string[]; plan: string;
  prescriptions: { drug: string; dose: string; frequency: string; duration: string }[]; next_visit: string;
}
interface Usage { model: string; inputTokens: number; outputTokens: number }

export interface AiProvider {
  name: string;
  readRadiograph(img: { body: Buffer; width: number; height: number; kind: string; teeth: number[]; locale: 'ar' | 'en' }): Promise<RadiographRead>;
  /** FR-SCR-02. `context` is the patient's record as text; the transcript is the visit. */
  draftNote(i: { transcript: string; context: string; locale: 'ar' | 'en' }): Promise<{ note: NoteDraft } & Usage>;
  /** FR-REFL-01. */
  draftReferral(i: { context: string; reason: string; to: string; images: string[]; locale: 'ar' | 'en'; author: string }): Promise<{ body: string } & Usage>;
}

export class AiUnavailable extends Error {}

// ───────────────────────────── Claude

const MODEL = process.env.AI_MODEL ?? 'claude-opus-5-5';
// High-resolution tier (Claude 4.7 and later): long edge ≤ 2576 px and ≤ 4784 visual tokens of 28×28.
const MAX_EDGE = 2576, MAX_TOKENS = 4784;

/** Python-style round (half to even), as the API rounds. */
const roundHalfEven = (v: number) => { const f = Math.floor(v), d = v - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1; };

/** The size the model reads an image at; sending exactly this size means no resize on its side. */
export function modelSize(width: number, height: number, maxEdge = MAX_EDGE, maxTokens = MAX_TOKENS): [number, number] {
  const fits = (w: number, h: number) => Math.ceil(w / 28) * 28 <= maxEdge && Math.ceil(h / 28) * 28 <= maxEdge && Math.ceil(w / 28) * Math.ceil(h / 28) <= maxTokens;
  if (fits(width, height)) return [width, height];
  if (height > width) { const [h, w] = modelSize(height, width, maxEdge, maxTokens); return [w, h]; }
  const aspect = width / height;
  let lo = 1, hi = width;
  while (lo + 1 < hi) { const mid = Math.floor((lo + hi) / 2); if (fits(mid, Math.max(roundHalfEven(mid / aspect), 1))) lo = mid; else hi = mid; }
  return [lo, Math.max(roundHalfEven(lo / aspect), 1)];
}

const ReadSchema = z.object({
  quality: z.array(z.object({
    code: z.enum(QUALITY_CODES),
    severity: z.enum(['minor', 'retake']),
    note: z.string(),
  })),
  findings: z.array(z.object({
    kind: z.enum(FINDING_KINDS),
    tooth: z.string().nullable(),
    surfaces: z.array(z.enum(['M', 'O', 'D', 'B', 'L'])),
    x: z.number(), y: z.number(), width: z.number(), height: z.number(),
    confidence: z.number(),
    severity: z.enum(['initial', 'moderate', 'advanced']).nullable(),
    note: z.string(),
  })),
});

const SYSTEM = `You read dental radiographs for a dentist, who reviews every finding before anything reaches the patient's record.

Report each of these you can see: caries, bone_loss, periapical_lesion, calculus, existing restoration (filling), crown, root_canal (obturated canal), implant, missing tooth.
For each finding give:
- tooth: the FDI number ("11"–"48", primary "51"–"85") only when the anatomy makes it clear; otherwise null. On a panoramic the patient's right is on the left of the image.
- surfaces: M, O, D, B, L where it applies (caries, restorations); empty otherwise.
- a tight box in absolute pixel coordinates of the image as you see it: x, y of the top-left corner, then width and height.
- confidence from 0 to 1, honest: a faint shadow that may be burnout or Mach band is low.
- severity for caries and bone loss (initial, moderate, advanced), null otherwise.
- note: one short sentence a dentist would write.
Do not report what is not visible; an empty list is a valid answer.

Also judge the image itself: cone_cut, missing_apices (periapicals), overlap (contacts not open on bitewings), overexposed, underexposed, wrong_side (a marker or anatomy shows the side or orientation is wrong), motion, positioning. Use severity "retake" only when the image cannot answer the clinical question; otherwise "minor".`;

const NoteSchema = z.object({
  complaint: z.string(), findings: z.string(), procedures: z.array(z.string()), plan: z.string(),
  prescriptions: z.array(z.object({ drug: z.string(), dose: z.string(), frequency: z.string(), duration: z.string() })),
  next_visit: z.string(),
});
const LetterSchema = z.object({ body: z.string() });

const NOTE_SYSTEM = `You write the dentist's clinical note from the recorded conversation of a dental visit. The dentist reviews and edits it and signs it; nothing is saved before that.

Use only what was said in the visit and what the record shows. Do not invent findings, teeth, doses or dates; leave a field empty ("" or []) when the visit did not cover it.
- complaint: the patient's chief complaint in their own terms, one or two sentences.
- findings: examination and radiographic findings, with FDI tooth numbers when said.
- procedures: what was done today, one item each.
- plan: what remains, in order.
- prescriptions: only medicines the dentist prescribed in the conversation.
- next_visit: when and what, if agreed.
The conversation may be in Egyptian or Gulf Arabic, English, or both. Write concisely, as a dentist writes.`;

const LETTER_SYSTEM = `You draft a referral letter from one dentist to a colleague. The referring dentist edits and approves it before it is sent.

Write a short, professional letter: greeting, the patient (name, age), the reason for referral, relevant findings with FDI tooth numbers, relevant medical history (allergies, conditions, medications that matter for the procedure), treatment so far, the attached radiographs by type and date, the question or request, and a closing with the referring dentist's name.
Use only facts from the record and the reason given. Plain text with short paragraphs; no markdown.`;

export function claudeProvider(client = new Anthropic()): AiProvider {
  async function structured<T>(schema: z.ZodType<T>, system: string, text: string, maxTokens: number) {
    const res = await client.beta.messages.parse({
      model: MODEL, max_tokens: maxTokens,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'medium', format: betaZodOutputFormat(schema) },
      system, messages: [{ role: 'user', content: text }],
    });
    if (res.stop_reason === 'refusal') throw new Error(`model declined (${res.stop_details?.category ?? 'no category'})`);
    if (res.stop_reason === 'max_tokens' || !res.parsed_output) throw new Error(`no usable answer (${res.stop_reason})`);
    return { out: res.parsed_output as T, model: res.model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
  }
  return {
    name: 'claude',
    async draftNote(i) {
      const r = await structured(NoteSchema, NOTE_SYSTEM,
        `<record>\n${i.context}\n</record>\n\n<visit_transcript>\n${i.transcript}\n</visit_transcript>\n\nWrite the note in ${i.locale === 'ar' ? 'Arabic' : 'English'}; keep drug names as written on the pack.`, 8000);
      return { note: r.out, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    },
    async draftReferral(i) {
      const r = await structured(LetterSchema, LETTER_SYSTEM,
        `<record>\n${i.context}\n</record>\n\nTo: ${i.to}\nReason for referral: ${i.reason}\nAttached radiographs: ${i.images.length ? i.images.join('; ') : 'none'}\nReferring dentist: ${i.author}\n\nWrite the letter in ${i.locale === 'ar' ? 'Arabic' : 'English'}.`, 6000);
      return { body: r.out.body, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    },
    async readRadiograph(img) {
      const [w, h] = modelSize(img.width, img.height);
      const png = await sharp(img.body).resize(w, h, { fit: 'fill' }).png().toBuffer();
      const lang = img.locale === 'ar' ? 'Arabic (Egyptian clinical register)' : 'English';
      const res = await client.beta.messages.parse({
        model: MODEL,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'high', format: betaZodOutputFormat(ReadSchema) },
        system: SYSTEM,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
            { type: 'text', text: `Image type: ${img.kind}. Image size: ${w}×${h} px.${img.teeth.length ? ` Teeth noted at capture: ${img.teeth.join(', ')}.` : ''} Write notes in ${lang}.` },
          ],
        }],
      });
      if (res.stop_reason === 'refusal') throw new Error(`model declined (${res.stop_details?.category ?? 'no category'})`);
      if (res.stop_reason === 'max_tokens' || !res.parsed_output) throw new Error(`no usable answer (${res.stop_reason})`);
      const sx = img.width / w, sy = img.height / h;
      const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
      return {
        model: res.model,
        inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens,
        quality: res.parsed_output.quality,
        findings: res.parsed_output.findings.map((f) => {
          const x = clamp(f.x, w), y = clamp(f.y, h);
          return {
            kind: f.kind, tooth: f.tooth && /^[1-8][1-8]$/.test(f.tooth) ? f.tooth : null, surfaces: [...new Set(f.surfaces)],
            box: { x: Math.round(x * sx), y: Math.round(y * sy), w: Math.round(clamp(f.width, w - x) * sx), h: Math.round(clamp(f.height, h - y) * sy) },
            confidence: clamp(f.confidence, 1), severity: f.severity, note: f.note.slice(0, 500),
          };
        }),
      };
    },
  };
}

// ───────────────────────────── Fake (tests, demos): fixed, plausible output

export const fakeProvider: AiProvider = {
  name: 'fake',
  async draftNote(i) {
    const said = i.transcript.trim();
    const teeth = [...new Set(said.match(/\b[1-4][1-8]\b/g) ?? [])];
    const ar = i.locale === 'ar';
    return {
      model: 'fake-writer', inputTokens: 0, outputTokens: 0,
      note: {
        complaint: said.split(/[.؟?!\n]/)[0]?.slice(0, 200) ?? '',
        findings: teeth.length ? (ar ? `فحص الأسنان: ${teeth.join('، ')}` : `Examined teeth: ${teeth.join(', ')}`) : '',
        procedures: /حشو|filling/i.test(said) ? [ar ? `حشو ${teeth[0] ?? ''}`.trim() : `Filling ${teeth[0] ?? ''}`.trim()] : [],
        plan: /عصب|root canal/i.test(said) ? (ar ? 'علاج عصب في الزيارة الجاية' : 'Root canal treatment next visit') : '',
        prescriptions: /amoxicillin|أموكسيسيلين/i.test(said) ? [{ drug: 'Amoxicillin 500 mg', dose: ar ? 'كبسولة' : '1 capsule', frequency: ar ? 'كل 8 ساعات' : 'every 8 hours', duration: ar ? '5 أيام' : '5 days' }] : [],
        next_visit: /أسبوع|week/i.test(said) ? (ar ? 'بعد أسبوع' : 'In one week') : '',
      },
    };
  },
  async draftReferral(i) {
    const ar = i.locale === 'ar';
    // The fake keeps only the lines a colleague needs; the real model writes the letter in prose.
    const facts = i.context.split('\n').filter((l) => /^(Allergies|Conditions|Medications|Chart|Planned|Radiographic|Last perio)/.test(l)).join('\n');
    const body = ar
      ? `الزميل العزيز ${i.to}،\n\nأحيل إليك المريض للسبب التالي: ${i.reason}.\n\nملخص الملف:\n${facts}\n\n${i.images.length ? `مرفق: ${i.images.join('، ')}.\n\n` : ''}شاكر تعاونك،\n${i.author}`
      : `Dear ${i.to},\n\nI am referring this patient for: ${i.reason}.\n\nSummary of the record:\n${facts}\n\n${i.images.length ? `Attached: ${i.images.join('; ')}.\n\n` : ''}With thanks,\n${i.author}`;
    return { body, model: 'fake-writer', inputTokens: 0, outputTokens: 0 };
  },
  async readRadiograph(img) {
    const t = img.teeth.length ? String(img.teeth[0]) : '16';
    const W = img.width, H = img.height;
    return {
      model: 'fake-reader', inputTokens: 0, outputTokens: 0, quality: [],
      findings: [
        { kind: 'caries', tooth: t, surfaces: ['O', 'D'], box: { x: Math.round(W * 0.2), y: Math.round(H * 0.3), w: Math.round(W * 0.06), h: Math.round(H * 0.08) },
          confidence: 0.82, severity: 'moderate', note: img.locale === 'ar' ? 'شفافية في السطح الإطباقي البعيد توحي بتسوس' : 'Radiolucency on the occlusal-distal surface consistent with caries' },
        { kind: 'restoration', tooth: null, surfaces: [], box: { x: Math.round(W * 0.55), y: Math.round(H * 0.6), w: Math.round(W * 0.05), h: Math.round(H * 0.06) },
          confidence: 0.64, severity: null, note: img.locale === 'ar' ? 'حشو قديم' : 'Existing restoration' },
      ],
    };
  },
};

const configured = (process.env.AI_PROVIDER ?? (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? 'claude' : 'off'));
let provider: AiProvider | null = configured === 'claude' ? claudeProvider() : configured === 'fake' ? fakeProvider : null;
export const aiProvider = () => provider;
export function setAiProvider(p: AiProvider | null) { provider = p; }

/** Exposure from the pixels alone: needs no model, so it runs for every radiograph. */
export async function exposureCheck(body: Buffer): Promise<QualityIssue[]> {
  const s = await sharp(body).greyscale().stats();
  const c = s.channels[0];
  if (c.mean < 35) return [{ code: 'underexposed', severity: c.mean < 20 ? 'retake' : 'minor', note: '' }];
  if (c.mean > 220) return [{ code: 'overexposed', severity: c.mean > 235 ? 'retake' : 'minor', note: '' }];
  return [];
}

export async function logUsage(db: Db, u: { tenantId: string; feature: string; model: string; inputTokens?: number; outputTokens?: number; units?: number; entityId?: string }) {
  await db.query('INSERT INTO ai_usage (tenant_id, feature, model, input_tokens, output_tokens, units, entity_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [u.tenantId, u.feature, u.model, u.inputTokens ?? 0, u.outputTokens ?? 0, u.units ?? 0, u.entityId ?? null]);
}
