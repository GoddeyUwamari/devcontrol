import { alertFor, closingReason, consecutiveRuns, settledReason } from '../rules';

describe('when an alert closes', () => {
  it.each([
    ['one resolved day', ['resolved'], 'finding_resolved'],
    ['one day marked as not an anomaly', ['not_anomaly'], 'finding_not_anomaly'],
    ['one withdrawn day', ['withdrawn'], 'aws_revised'],
    ['all settled: what a person resolved is named first', ['withdrawn', 'not_anomaly', 'resolved'], 'finding_resolved'],
    ['all settled: then not an anomaly', ['withdrawn', 'not_anomaly'], 'finding_not_anomaly'],
    ['one day still open', ['resolved', 'open'], null],
    ['one day only acknowledged', ['withdrawn', 'acknowledged', 'not_anomaly'], null],
    ['no days at all', [], null],
  ] as const)('%s', (_name, statuses, reason) => {
    expect(closingReason(statuses)).toBe(reason);
  });

  it('an open or acknowledged day is not settled', () => {
    expect([settledReason('open'), settledReason('acknowledged')]).toEqual([null, null]);
  });
});

describe('which days belong together', () => {
  it('splits at a gap, across a month and a leap day, whatever the order given', () => {
    expect(consecutiveRuns(['2028-03-01', '2028-02-28', '2028-02-29', '2028-03-03'])).toEqual([['2028-02-28', '2028-02-29', '2028-03-01'], ['2028-03-03']]);
    expect(consecutiveRuns([])).toEqual([]);
  });

  const early = { id: 'early', days: ['2026-12-20', '2026-12-21'] };
  const late = { id: 'late', days: ['2026-12-25'] };
  it.each([
    ['the day after', ['2026-12-22'], 'early'],
    ['the day before', ['2026-12-19'], 'early'],
    ['a gap of one day', ['2026-12-23'], null],
    ['a run that reaches an alert only at its end', ['2026-12-23', '2026-12-24'], 'late'],
    ['a run that touches two: the earlier', ['2026-12-22', '2026-12-23', '2026-12-24'], 'early'],
  ])('%s', (_name, run, id) => {
    expect(alertFor(run, [late, early])?.id ?? null).toBe(id);
    expect(alertFor(run, [early, late])?.id ?? null).toBe(id);
  });

  it('no alert is open', () => expect(alertFor(['2026-12-22'], [])).toBeNull());
});
