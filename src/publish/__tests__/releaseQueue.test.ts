/**
 * One refused run must not hold back every run behind it (2026-11-14: an
 * OWN_DUPLICATE at the head of the queue stopped all releases for six days).
 */
jest.mock('../publishRun', () => {
  class PublishRefused extends Error {
    constructor(public reason: string) {
      super(reason);
    }
  }
  return { PublishRefused, publishRun: jest.fn() };
});
jest.mock('../../qa/regate', () => ({ regate: () => ({ passed: true, findings: [] }) }));
jest.mock('../releaseLock', () => ({ takeReleaseLock: () => ({ release: () => undefined }) }));
jest.mock('../../canon/load', () => ({ loadPersona: () => ({ name: 'Show' }) }));

const runs: Record<string, { noteFailure: jest.Mock; clearFailure: jest.Mock }> = {};
jest.mock('../../run/store', () => ({
  Run: {
    list: () => ['a', 'b', 'c'],
    open: (id: string) => {
      runs[id] ??= { noteFailure: jest.fn(), clearFailure: jest.fn() };
      return {
        ...runs[id],
        id,
        manifest: {
          personaId: 'root-health',
          releaseAt: `2026-11-0${['a', 'b', 'c'].indexOf(id) + 1}T08:00:00Z`,
          releaseApprovedAt: '2026-10-01T00:00:00Z',
        },
        isComplete: () => false,
        hasArtifact: () => true,
        readArtifact: () => ({ title: id }),
      };
    },
  },
}));
jest.mock('../../script/write', () => ({ scriptSchema: {} }));

import { PublishRefused, publishRun } from '../publishRun';
import { releaseDue } from '../release';

it('skips a refused run, notes why on it, and releases the next one', async () => {
  (publishRun as jest.Mock)
    .mockRejectedValueOnce(new PublishRefused('OWN_DUPLICATE'))
    .mockResolvedValueOnce({ audioId: 'x', url: 'u' });

  const result = await releaseDue(new Date('2026-11-14T00:00:00Z'));

  expect(result.failed.map((f) => f.runId)).toEqual(['a']);
  expect(result.released.map((r) => r.runId)).toEqual(['b']);
  expect(result.remaining).toBe(1);
  expect(runs.a!.noteFailure).toHaveBeenCalledWith(expect.stringContaining('OWN_DUPLICATE'), 'publish');
  expect(publishRun).toHaveBeenCalledTimes(2);
});

describe('refusalHold: a refused publish is not re-uploaded every tick', () => {
  const { refusalHold } = jest.requireActual('../release') as typeof import('../release');
  const now = new Date('2026-11-22T12:00:00Z');
  const fail = (message: string, at = '2026-11-22T11:55:00Z') => ({ at, message, stage: 'publish' });
  const approved = '2026-11-01T00:00:00Z';

  it('holds a 4xx refusal until the date is approved again', () => {
    const m = { lastFailure: fail('scheduled release refused: publish failed (409): OWN_DUPLICATE', '2026-11-10T00:00:00Z'), releaseApprovedAt: approved };
    expect(refusalHold(m, now)).toContain('409');
    expect(refusalHold({ ...m, releaseApprovedAt: '2026-11-21T00:00:00Z' }, now)).toBeNull();
  });

  it('retries other failures only after an hour', () => {
    const m = { lastFailure: fail('publish failed (502): bad gateway'), releaseApprovedAt: approved };
    expect(refusalHold(m, now)).not.toBeNull();
    expect(refusalHold(m, new Date('2026-11-22T13:00:00Z'))).toBeNull();
    expect(refusalHold({ ...m, lastFailure: fail('publish failed (429): slow down') }, now)).toContain('hour');
  });

  it('ignores failures from other stages', () => {
    expect(refusalHold({ lastFailure: { ...fail('(409)'), stage: 'voice' }, releaseApprovedAt: approved }, now)).toBeNull();
  });
});
