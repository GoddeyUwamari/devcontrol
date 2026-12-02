/**
 * Credit evidence parsing (pure): the RECORD_TYPE read's period, which
 * services had Credit lines and the last month, and the note: shown only
 * when Credit lines were recorded, never from spend.
 */
import { CREDIT_NOTE } from '../../../config/cost-anomalies';
import { creditEvidenceFrom, creditNoteFor, creditReadPeriodUtc } from '../credit-evidence';

describe('the credit-evidence read period', () => {
  it('the previous 4 full months plus the month to date, End exclusive (tomorrow)', () => {
    expect(creditReadPeriodUtc(new Date('2026-12-01T20:00:00Z'))).toEqual({ start: '2026-08-01', end: '2026-12-02' });
    expect(creditReadPeriodUtc(new Date('2027-02-28T23:59:59Z'))).toEqual({ start: '2026-10-01', end: '2027-03-01' });
  });
});

describe('credit evidence per service', () => {
  it('records Credit lines and the latest month they appear; other record types never count', () => {
    const evidence = creditEvidenceFrom([
      { month: '2026-08-01', recordType: 'Usage', service: 'A', amount: 120 },
      { month: '2026-08-01', recordType: 'Credit', service: 'A', amount: -120 },
      { month: '2026-10-01', recordType: 'Credit', service: 'A', amount: -80 },
      { month: '2026-11-01', recordType: 'Usage', service: 'A', amount: 95 },
      { month: '2026-09-01', recordType: 'Refund', service: 'B', amount: -30 },
      { month: '2026-09-01', recordType: 'Usage', service: 'B', amount: 30 },
      { month: '2026-11-01', recordType: 'Credit', service: 'C', amount: -0.001 },
      { month: '2026-11-01', recordType: 'Usage', service: 'C', amount: 0.001 },
    ]);
    expect(Object.fromEntries(evidence)).toEqual({
      A: { creditLinesRecorded: true, lastCreditMonth: '2026-10-01' },
      B: { creditLinesRecorded: false, lastCreditMonth: null },
      C: { creditLinesRecorded: false, lastCreditMonth: null }, // under half a cent: no line worth stating
    });
  });

  it('the note appears only when Credit lines were recorded; not recorded and unknown show none', () => {
    expect(creditNoteFor({ state: 'recorded', lastCreditMonth: '2026-10-01', checkedAt: '2026-12-01T20:00:00.000Z' })).toBe(CREDIT_NOTE);
    expect(creditNoteFor({ state: 'not_recorded', checkedAt: '2026-12-01T20:00:00.000Z' })).toBeNull();
    expect(creditNoteFor({ state: 'unknown' })).toBeNull();
    expect(CREDIT_NOTE).toBe(
      'This service previously had credits recorded against it. The increase may reflect a change in credits rather than higher usage.'
    );
  });
});
