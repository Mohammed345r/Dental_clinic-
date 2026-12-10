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

const HealthSchema = z.object({
  summary: z.string(),
  entries: z.array(z.object({
    kind: z.enum(['condition', 'allergy', 'medication', 'lab', 'radiology', 'surgery', 'report', 'vaccination']),
    label: z.string(), term: z.string(), detail: z.string(), value: z.string(), unit: z.string(), reference_range: z.string(),
    date: z.string(), severity: z.enum(['low', 'moderate', 'high']).nullable(), dental_alert: z.string(),
  })),
});
const HEALTH_SYSTEM = `You read a medical document a patient uploaded to their dental clinic app: a lab report, a radiology report, a discharge summary, a prescription from another doctor, or a vaccination card. Propose structured entries for the patient's medical file. The patient confirms each one before it is saved, and the dental team sees them marked as patient-reported.

Only extract what the document states; never infer a diagnosis that is not written. If the document is unreadable or not medical, return no entries and say so in summary.
- kind: lab (one entry per test), medication, allergy, condition (diagnoses, chronic problems), radiology, surgery, report, vaccination.
- label: as written, in the document's language. term: a short normalised English key in lower case: the generic drug name ("warfarin", "alendronate"), the test ("hba1c", "inr", "platelets"), the allergen ("penicillin"), the condition ("diabetes", "hypertension", "pregnancy").
- value, unit, reference_range: for lab results, as printed; otherwise "". date: YYYY-MM-DD when printed, else "".
- severity: high for results far outside range or allergies with anaphylaxis; moderate for out-of-range; low or null otherwise.
- dental_alert: one sentence when the entry changes dental care (anticoagulants or antiplatelets and bleeding, bisphosphonates and osteonecrosis, HbA1c above 7 % and healing, low platelets, a new drug allergy, pregnancy, immunosuppression); otherwise "".
- summary: one or two sentences for the patient, in the requested language.`;

export interface AiProvider {
  name: string;
  readRadiograph(img: { body: Buffer; width: number; height: number; kind: string; teeth: number[]; locale: 'ar' | 'en' }): Promise<RadiographRead>;
  /** FR-SCR-02. `context` is the patient's record as text; the transcript is the visit. */
  draftNote(i: { transcript: string; context: string; locale: 'ar' | 'en' }): Promise<{ note: NoteDraft } & Usage>;
  /** FR-REFL-01. */
  draftReferral(i: { context: string; reason: string; to: string; images: string[]; locale: 'ar' | 'en'; author: string }): Promise<{ body: string } & Usage>;
  /** FR-CLM-02 narratives, FR-DEN-02 appeal letters, FR-AIC-01 policy questions. */
  insuranceText(i: { task: InsuranceTask; context: string; question?: string; locale: 'ar' | 'en' }): Promise<{ text: string; sources: string[] } & Usage>;
  /** FR-MED-04/08: a lab result, report or prescription the patient uploaded, read into proposed entries. */
  readHealthDocument(i: { body: Buffer; type: string; name: string; locale: 'ar' | 'en' }): Promise<HealthRead & Usage>;
  /** FR-SUR-01: how close a lower third molar's roots are to the inferior alveolar canal on a CBCT view. */
  nerveProximity(i: { body: Buffer; width: number; height: number; tooth: '38' | '48'; locale: 'ar' | 'en' }): Promise<NerveRead & Usage>;
  /** FR-LCM-03: a lab-case comment between clinic and partner, into the other side's language. */
  translate(i: { text: string; to: 'ar' | 'en' }): Promise<{ text: string } & Usage>;
  /** FR-LCM-04: the whole case thread in a few lines: where it stands, what was decided, what is open. */
  summarizeCase(i: { context: string; locale: 'ar' | 'en' }): Promise<{ summary: string; open_items: string[] } & Usage>;
  /** FR-OMN-04: a conversation in a few lines, and which approved templates fit the next reply (ids only). */
  inboxAssist(i: { thread: string; templates: { id: string; title: string; body: string }[]; locale: 'ar' | 'en' }): Promise<InboxAssist & Usage>;
  /** FR-CCH-02: how a visit explained the plan, what went unanswered, and what was said. */
  coachVisit(i: { transcript: string; plan: string; locale: 'ar' | 'en' }): Promise<VisitCoaching & Usage>;
}
export interface InboxAssist { summary: string; template_ids: string[] }
export const COACH_THEMES = ['options_offered', 'cost_discussed', 'benefits_explained', 'risks_explained', 'visual_aids', 'next_steps', 'questions_invited'] as const;
export interface VisitCoaching {
  score: number; summary: string; strengths: string[]; improvements: string[]; unanswered: string[];
  themes: Record<typeof COACH_THEMES[number], boolean>;
}
export interface NerveRead { proximity: 'no_contact' | 'within_2mm' | 'contact'; confidence: number; note: string }

export type InsuranceTask = 'narrative' | 'appeal' | 'question';
export const HEALTH_KINDS = ['condition', 'allergy', 'medication', 'lab', 'radiology', 'surgery', 'report', 'vaccination'] as const;
export interface HealthProposal {
  kind: typeof HEALTH_KINDS[number]; label: string; term: string; detail: string;
  value: string; unit: string; reference_range: string; date: string; severity: 'low' | 'moderate' | 'high' | null;
  /** Why it matters for dental care (FR-MED-08), or "" when it does not. */
  dental_alert: string;
}
export interface HealthRead { entries: HealthProposal[]; summary: string }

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

const NerveSchema = z.object({ proximity: z.enum(['no_contact', 'within_2mm', 'contact']), confidence: z.number(), note: z.string() });
const NERVE_SYSTEM = `You look at a CBCT view (a cross-section or panoramic reconstruction) for a dentist planning the removal of a lower third molar.
Judge how close the roots of the named tooth are to the inferior alveolar canal:
- contact: the canal touches or is crossed by a root, its cortex is interrupted, or the root darkens where it crosses the canal;
- within_2mm: the canal is separate but less than about 2 mm from the roots;
- no_contact: 2 mm or more of bone between them.
If the canal or the tooth cannot be seen, choose the closer class and say so with a low confidence. confidence from 0 to 1. note: one short sentence a dentist would write.
The dentist confirms or changes your answer before it is used.`;

const NoteSchema = z.object({
  complaint: z.string(), findings: z.string(), procedures: z.array(z.string()), plan: z.string(),
  prescriptions: z.array(z.object({ drug: z.string(), dose: z.string(), frequency: z.string(), duration: z.string() })),
  next_visit: z.string(),
});
const LetterSchema = z.object({ body: z.string() });
const InsuranceSchema = z.object({ text: z.string(), sources: z.array(z.string()) });
const INSURANCE_SYSTEM: Record<InsuranceTask, string> = {
  narrative: `You write the clinical narrative a dental insurance claim needs: why each procedure was necessary, from the record given. A dentist approves it before it is sent to the payer.
Use only facts in the record (findings, radiographs, chart, history); never invent a finding or a measurement. Two to five sentences per procedure, clinical and plain, with tooth numbers in FDI. No greeting or signature. sources: the record lines you relied on.`,
  appeal: `You draft an appeal letter to a dental insurer that denied (or partly paid) a claim. The clinic edits and submits it.
State the claim, the denial reason quoted, and why the procedure was covered and necessary, using only the record and the policy text given. Address the reason directly; ask for re-review of the named items. Polite, short (under 250 words), with a subject line first. sources: the record or policy lines you relied on.`,
  question: `You answer a dental clinic's staff about a patient's insurance policy: limits, exclusions, waiting periods, co-pay, pre-authorisation. Answer only from the policy text and the payer rules given; if they do not say, answer that the policy does not say and suggest asking the payer. One short paragraph. sources: quote the policy lines you used (verbatim, short).`,
};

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

const TranslateSchema = z.object({ text: z.string() });
const TRANSLATE_SYSTEM = `You translate messages between a dental clinic and its dental lab, between Arabic (Egyptian or Gulf) and English.
Keep tooth numbers, shades (A2, BL1…), materials, measurements and product names exactly as written. Keep the tone and length; do not add or explain anything. Return only the translation.`;
const CaseSummarySchema = z.object({ summary: z.string(), open_items: z.array(z.string()) });
const CASE_SUMMARY_SYSTEM = `You summarise the thread of one dental lab case for the dentist or the lab: the prescription, the design versions and decisions, the production steps, and the comments in order.
Write 3 to 6 short sentences on where the case stands and what was decided, then list what is still open (questions not answered, changes asked for, missing files). Use only what the thread says; no markdown.`;

const InboxAssistSchema = z.object({ summary: z.string(), template_ids: z.array(z.string()) });
const INBOX_SYSTEM = `You help a dental clinic's front-desk agent with one patient conversation that may span WhatsApp, SMS, Messenger, Instagram, the website chat and the patient app.
Summarise in 2 to 4 short sentences who is writing, what they want and what is still open. Then pick up to 3 of the clinic's approved reply templates that fit the next reply, best first, by id.
Pick only ids from the list given; pick none if none fits. Never write a reply of your own. No markdown.`;
const CoachSchema = z.object({
  score: z.number().int().min(1).max(5), summary: z.string(), strengths: z.array(z.string()), improvements: z.array(z.string()), unanswered: z.array(z.string()),
  themes: z.object({ options_offered: z.boolean(), cost_discussed: z.boolean(), benefits_explained: z.boolean(), risks_explained: z.boolean(), visual_aids: z.boolean(), next_steps: z.boolean(), questions_invited: z.boolean() }),
});
const COACH_SYSTEM = `You coach a dentist or treatment coordinator on how they present treatment, from the transcript of one recorded visit (the patient consented to the recording).
Score how well the treatment plan was explained, 1 (not explained) to 5 (clear, complete, checked the patient understood).
List up to 3 strengths and up to 3 specific improvements, written to the person, kind and practical.
List the patient's questions that were not answered, in the patient's words, shortened.
Mark which of these happened: options offered, cost discussed, benefits explained, risks explained, visual aids used (X-ray, photos, model, screen), next steps agreed, questions invited.
Judge only the communication, never the clinical decisions. Use only what the transcript says. No markdown.`;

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
    async insuranceText(i) {
      const r = await structured(InsuranceSchema, INSURANCE_SYSTEM[i.task],
        `${i.context}${i.question ? `\n\n<question>\n${i.question}\n</question>` : ''}\n\nWrite in ${i.locale === 'ar' ? 'Arabic' : 'English'}.`, 4000);
      return { ...r.out, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    },
    async readHealthDocument(i) {
      const isPdf = i.type === 'application/pdf';
      const media = isPdf ? null : await sharp(i.body).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
      const res = await client.beta.messages.parse({
        model: MODEL, max_tokens: 8000,
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        output_config: { effort: 'medium', format: betaZodOutputFormat(HealthSchema) },
        system: HEALTH_SYSTEM,
        messages: [{ role: 'user', content: [
          isPdf
            ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: i.body.toString('base64') } }
            : { type: 'image', source: { type: 'base64', media_type: 'image/png', data: media!.toString('base64') } },
          { type: 'text', text: `File name: ${i.name}. Write labels as printed and the summary in ${i.locale === 'ar' ? 'Arabic' : 'English'}.` },
        ] }],
      });
      if (res.stop_reason === 'refusal') throw new Error(`model declined (${res.stop_details?.category ?? 'no category'})`);
      if (res.stop_reason === 'max_tokens' || !res.parsed_output) throw new Error(`no usable answer (${res.stop_reason})`);
      return { ...res.parsed_output, model: res.model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
    },
    async translate(i) {
      const r = await structured(TranslateSchema, TRANSLATE_SYSTEM, `Translate into ${i.to === 'ar' ? 'Arabic' : 'English'}:\n<message>\n${i.text}\n</message>`, 2000);
      return { text: r.out.text, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    },
    async summarizeCase(i) {
      const r = await structured(CaseSummarySchema, CASE_SUMMARY_SYSTEM, `<case>\n${i.context}\n</case>\n\nWrite in ${i.locale === 'ar' ? 'Arabic' : 'English'}.`, 3000);
      return { ...r.out, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    },
    async inboxAssist(i) {
      const list = i.templates.map((t) => `<template id="${t.id}" title="${t.title}">\n${t.body}\n</template>`).join('\n');
      const r = await structured(InboxAssistSchema, INBOX_SYSTEM, `<templates>\n${list}\n</templates>\n\n<conversation>\n${i.thread}\n</conversation>\n\nWrite the summary in ${i.locale === 'ar' ? 'Arabic' : 'English'}.`, 2000);
      return { ...r.out, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    },
    async coachVisit(i) {
      const r = await structured(CoachSchema, COACH_SYSTEM, `<plan>\n${i.plan || 'No written plan.'}\n</plan>\n\n<visit_transcript>\n${i.transcript}\n</visit_transcript>\n\nWrite in ${i.locale === 'ar' ? 'Arabic' : 'English'}.`, 4000);
      return { ...r.out, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    },
    async nerveProximity(i) {
      const [w, h] = modelSize(i.width, i.height);
      const png = await sharp(i.body).resize(w, h, { fit: 'fill' }).png().toBuffer();
      const res = await client.beta.messages.parse({
        model: MODEL, max_tokens: 4000,
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        output_config: { effort: 'high', format: betaZodOutputFormat(NerveSchema) },
        system: NERVE_SYSTEM,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
          { type: 'text', text: `Tooth ${i.tooth} (FDI). Write the note in ${i.locale === 'ar' ? 'Arabic (Egyptian clinical register)' : 'English'}.` },
        ] }],
      });
      if (res.stop_reason === 'refusal') throw new Error(`model declined (${res.stop_details?.category ?? 'no category'})`);
      if (res.stop_reason === 'max_tokens' || !res.parsed_output) throw new Error(`no usable answer (${res.stop_reason})`);
      const o = res.parsed_output;
      return { proximity: o.proximity, confidence: Math.min(Math.max(o.confidence, 0), 1), note: o.note.slice(0, 500), model: res.model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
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
  async insuranceText(i) {
    const ar = i.locale === 'ar';
    const lines = i.context.split('\n').filter((l) => l.trim());
    if (i.task === 'question') {
      // The fake finds the policy line that shares the most words with the question.
      const words = (i.question ?? '').toLowerCase().split(/\W+/).filter((w) => w.length > 3);
      const best = lines.map((l) => ({ l, n: words.filter((w) => l.toLowerCase().includes(w)).length })).sort((a, b) => b.n - a.n)[0];
      return best?.n ? { text: best.l.trim(), sources: [best.l.trim()], model: 'fake-writer', inputTokens: 0, outputTokens: 0 }
        : { text: ar ? 'الوثيقة مش بتقول. اسأل شركة التأمين.' : 'The policy does not say. Ask the payer.', sources: [], model: 'fake-writer', inputTokens: 0, outputTokens: 0 };
    }
    const facts = lines.filter((l) => /^(Procedure|Radiographic|Chart|Denial|Claim)/.test(l));
    const text = i.task === 'narrative'
      ? (ar ? `المريض احتاج الإجراءات التالية بناءً على الفحص والأشعة:\n${facts.join('\n')}` : `The patient needed the following, based on examination and radiographs:\n${facts.join('\n')}`)
      : (ar ? `الموضوع: طلب إعادة مراجعة المطالبة\n\nنرجو إعادة مراجعة المطالبة للأسباب التالية:\n${facts.join('\n')}` : `Subject: Request for re-review of the claim\n\nPlease re-review the claim for the following reasons:\n${facts.join('\n')}`);
    return { text, sources: facts, model: 'fake-writer', inputTokens: 0, outputTokens: 0 };
  },
  async readHealthDocument(i) {
    // The fake "reads" a lab sheet whose name says what it is: enough to exercise confirm and alerts.
    const ar = i.locale === 'ar';
    const n = i.name.toLowerCase();
    const entries: HealthProposal[] = [];
    if (/lab|hba1c|تحليل/.test(n)) {
      entries.push({ kind: 'lab', label: 'HbA1c', term: 'hba1c', detail: '', value: '8.1', unit: '%', reference_range: '4.0-5.6', date: '2026-11-20', severity: 'moderate',
        dental_alert: ar ? 'السكر التراكمي عالي: التئام أبطأ وخطر عدوى بعد الجراحة.' : 'HbA1c above target: slower healing and higher infection risk after surgery.' });
      entries.push({ kind: 'lab', label: 'Platelets', term: 'platelets', detail: '', value: '250', unit: '10^3/uL', reference_range: '150-400', date: '2026-11-20', severity: null, dental_alert: '' });
    }
    if (/rx|warfarin|روشتة/.test(n)) {
      entries.push({ kind: 'medication', label: 'Warfarin 5 mg', term: 'warfarin', detail: ar ? 'قرص يوميًا' : 'One tablet daily', value: '', unit: '', reference_range: '', date: '', severity: 'high',
        dental_alert: ar ? 'مسيّل للدم: اطلب INR قبل أي خلع أو جراحة.' : 'Anticoagulant: check INR before extractions or surgery.' });
    }
    return { entries, summary: entries.length ? (ar ? `لقينا ${entries.length} بند في الملف. راجعهم قبل الحفظ.` : `Found ${entries.length} items. Check them before saving.`) : (ar ? 'مقدرناش نقرا بيانات طبية من الملف ده.' : 'No medical data could be read from this file.'),
      model: 'fake-reader', inputTokens: 0, outputTokens: 0 };
  },
  async translate(i) {
    // The fake marks the language it "translated" into; the real model writes the translation.
    return { text: `[${i.to.toUpperCase()}] ${i.text}`, model: 'fake-writer', inputTokens: 0, outputTokens: 0 };
  },
  async summarizeCase(i) {
    const lines = i.context.split('\n').filter((l) => l.trim());
    const head = lines.filter((l) => /^(Case|Stage|Design|Step)/.test(l)).slice(0, 4);
    const open = lines.filter((l) => /\?\s*$|؟\s*$/.test(l)).map((l) => l.replace(/^[^:]+:\s*/, '')).slice(0, 5);
    return { summary: head.join(' — ') || (i.locale === 'ar' ? 'لا يوجد ما يلخص بعد.' : 'Nothing to summarise yet.'), open_items: open, model: 'fake-writer', inputTokens: 0, outputTokens: 0 };
  },
  async inboxAssist(i) {
    // The fake ranks templates by the words they share with the contact's last lines.
    const lines = i.thread.split('\n').filter((l) => l.trim());
    const last = lines.filter((l) => /^(Contact|In)/i.test(l)).slice(-3).join(' ').toLowerCase();
    const words = new Set(last.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
    const ranked = i.templates
      .map((t) => ({ id: t.id, n: `${t.title} ${t.body}`.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => words.has(w)).length }))
      .filter((t) => t.n > 0).sort((a, b) => b.n - a.n).slice(0, 3).map((t) => t.id);
    return { summary: lines.slice(-2).join(' — ') || (i.locale === 'ar' ? 'محادثة فاضية.' : 'Empty conversation.'), template_ids: ranked, model: 'fake-writer', inputTokens: 0, outputTokens: 0 };
  },
  async coachVisit(i) {
    const t = i.transcript;
    const has = (re: RegExp) => re.test(t);
    const themes = {
      options_offered: has(/option|alternative|خيار|بديل|اختيار/i), cost_discussed: has(/cost|price|pay|سعر|تكلفة|تمن|ادفع|تقسيط/i),
      benefits_explained: has(/benefit|protect|save|فايدة|هيحمي|هيحافظ|ميزة/i), risks_explained: has(/risk|if we don.t|lose|خطر|لو سبناه|هتخسر|مضاعفات/i),
      visual_aids: has(/x-?ray|photo|screen|أشعة|صورة|الشاشة/i), next_steps: has(/next visit|book|appointment|الزيارة الجاية|نحجز|ميعاد/i),
      questions_invited: has(/any questions|عندك أي سؤال|في أسئلة|حاجة مش واضحة/i),
    };
    const n = Object.values(themes).filter(Boolean).length;
    const sentences = t.split(/\n|(?<=[.!؟?])\s+/).map((x) => x.trim()).filter(Boolean);
    const unanswered = sentences.filter((x, k) => /[?؟]$/.test(x) && /^(patient|المريض|مريض)\s*:/i.test(x) && !(sentences[k + 1] ?? '').match(/^(dentist|doctor|الدكتور|الطبيب)\s*:/i))
      .map((x) => x.replace(/^[^:]+:\s*/, '')).slice(0, 5);
    const ar = i.locale === 'ar';
    return {
      score: Math.max(1, Math.min(5, 1 + Math.round(n * 4 / 7))), summary: ar ? `اتكلمت عن ${n} من 7 نقاط أساسية في شرح الخطة.` : `Covered ${n} of 7 key points when presenting the plan.`,
      strengths: [themes.visual_aids && (ar ? 'استخدمت الأشعة في الشرح' : 'Used the X-ray to explain'), themes.options_offered && (ar ? 'عرضت أكتر من اختيار' : 'Offered more than one option')].filter(Boolean) as string[],
      improvements: [!themes.cost_discussed && (ar ? 'وضّح التكلفة وطرق الدفع' : 'Explain the cost and how to pay'), !themes.questions_invited && (ar ? 'اسأل المريض لو عنده أسئلة قبل ما تخلص' : 'Ask for questions before you finish'), !themes.risks_explained && (ar ? 'وضّح إيه اللي هيحصل لو العلاج اتأجل' : 'Say what happens if treatment waits')].filter(Boolean).slice(0, 3) as string[],
      unanswered, themes, model: 'fake-writer', inputTokens: 0, outputTokens: 0,
    };
  },
  async nerveProximity(i) {
    const ar = i.locale === 'ar';
    return i.tooth === '48'
      ? { proximity: 'contact', confidence: 0.78, note: ar ? 'القناة السنية السفلية ملامسة لجذور الضرس وفيه انقطاع في القشرة' : 'Canal in contact with the roots, cortex interrupted', model: 'fake-reader', inputTokens: 0, outputTokens: 0 }
      : { proximity: 'within_2mm', confidence: 0.7, note: ar ? 'القناة قريبة من الجذور بأقل من ٢ مم' : 'Canal within 2 mm of the roots', model: 'fake-reader', inputTokens: 0, outputTokens: 0 };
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

export async function logUsage(db: Db, u: { tenantId: string | null; feature: string; model: string; inputTokens?: number; outputTokens?: number; units?: number; entityId?: string }) {
  await db.query('INSERT INTO ai_usage (tenant_id, feature, model, input_tokens, output_tokens, units, entity_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [u.tenantId, u.feature, u.model, u.inputTokens ?? 0, u.outputTokens ?? 0, u.units ?? 0, u.entityId ?? null]);
}
