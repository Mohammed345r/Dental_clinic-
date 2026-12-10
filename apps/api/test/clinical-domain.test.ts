import { describe, expect, it } from 'vitest';
import { checkDrug, isBlocking, type Drug, type MedicalItem } from '../src/domain/rx-rules.js';
import { fdiToAda, isValidFdi, normaliseSurfaces, teethFor } from '../src/domain/odontogram.js';
import { discountNeedsApproval, optionTotals } from '../src/domain/plan-rules.js';
import { DRUGS } from '../src/domain/clinical-data.js';

const D = (id: string): Drug => { const d = DRUGS.find((x) => x.id === id)!; return { id: d.id, generic: d.generic, name_en: d.en, classes: d.classes }; };
const item = (kind: string, term: string, source: 'clinic' | 'patient' = 'clinic'): MedicalItem => ({ kind, term, label: term, source, recorded_at: '2026-11-01' });

describe('prescription safety rules (FR-RX-02..04)', () => {
  it('blocks a documented allergy and suggests safer drugs', () => {
    const a = checkDrug(D('amoxicillin-500'), [item('allergy', 'penicillin')], { ageYears: 30 });
    expect(a[0]).toMatchObject({ code: 'allergy', severity: 'high', blocking: true, source: { kind: 'clinic', label: 'penicillin' } });
    expect(a[0].alternatives).toEqual(['clindamycin', 'azithromycin']);
  });
  it('flags cross-allergy (penicillin → cephalosporin) without blocking', () => {
    const a = checkDrug(D('cefalexin-500'), [item('allergy', 'penicillin')], { ageYears: 30 });
    expect(a).toEqual([expect.objectContaining({ code: 'cross_allergy', severity: 'moderate', blocking: false })]);
  });
  it('blocks NSAIDs with warfarin and names the patient-reported source', () => {
    const a = checkDrug(D('ibuprofen-400'), [item('medication', 'warfarin', 'patient')], { ageYears: 60 });
    expect(isBlocking(a)).toBe(true);
    expect(a[0].source).toMatchObject({ kind: 'patient', date: '2026-11-01' });
    expect(a[0].alternatives).toContain('paracetamol');
  });
  it('checks conditions, age and duplicates on the same prescription', () => {
    expect(checkDrug(D('doxycycline-100'), [item('condition', 'pregnancy')], { ageYears: 28 })[0]).toMatchObject({ code: 'condition', severity: 'high' });
    expect(checkDrug(D('doxycycline-100'), [], { ageYears: 6 })[0]).toMatchObject({ code: 'age', blocking: true });
    expect(checkDrug(D('ibuprofen-400'), [], { ageYears: 30 }, [D('diclofenac-50')])[0]).toMatchObject({ code: 'duplicate', severity: 'moderate' });
  });
  it('allows the usual amoxicillin + metronidazole combination with no alert', () => {
    expect(checkDrug(D('metronidazole-500'), [], { ageYears: 30 }, [D('amoxicillin-500')])).toEqual([]);
  });
  it('flags metronidazole with warfarin already on the same prescription file', () => {
    expect(isBlocking(checkDrug(D('metronidazole-500'), [item('medication', 'warfarin')], { ageYears: 50 }))).toBe(true);
  });
});

describe('odontogram numbering (FR-ODO-01)', () => {
  it('knows adult, child and mixed dentition', () => {
    expect(teethFor('adult')).toHaveLength(32);
    expect(teethFor('child')).toHaveLength(20);
    expect(teethFor('mixed')).toHaveLength(52);
    expect(isValidFdi('36')).toBe(true);
    expect(isValidFdi('56')).toBe(false);
  });
  it('converts FDI to ADA universal', () => {
    expect(['18', '11', '21', '28', '38', '31', '41', '48'].map(fdiToAda)).toEqual(['1', '8', '9', '16', '17', '24', '25', '32']);
    expect(['55', '51', '61', '65', '75', '71', '81', '85'].map(fdiToAda)).toEqual(['A', 'E', 'F', 'J', 'K', 'O', 'P', 'T']);
  });
  it('keeps surfaces only for per-surface findings', () => {
    expect(normaliseSurfaces('filling', ['d', 'O', 'X', 'M'])).toEqual(['M', 'O', 'D']);
    expect(normaliseSurfaces('crown', ['O'])).toEqual([]);
  });
});

describe('plan money (FR-TPL-02/05)', () => {
  it('totals live items and counts done work', () => {
    expect(optionTotals([{ fee: 1000, discount: 100, status: 'done' }, { fee: 500, discount: 0, status: 'planned' }, { fee: 900, discount: 0, status: 'cancelled' }]))
      .toEqual({ gross: 1500, discount: 100, net: 1400, done: 900 });
  });
  it('needs approval only above the owner limit', () => {
    expect(discountNeedsApproval(1000, 100, 10)).toBe(false);
    expect(discountNeedsApproval(1000, 101, 10)).toBe(true);
  });
});
