import { beforeEach, describe, expect, test, vi } from 'vitest';
import { getJourney } from './getJourney';

const { state, prismaRawQuery, prismaParseFilters, clickhouseRawQuery, clickhouseParseFilters } =
  vi.hoisted(() => ({
    state: { mode: 'prisma' as 'prisma' | 'clickhouse' },
    prismaRawQuery: vi.fn(),
    prismaParseFilters: vi.fn(),
    clickhouseRawQuery: vi.fn(),
    clickhouseParseFilters: vi.fn(),
  }));

vi.mock('@/lib/db', () => ({
  CLICKHOUSE: 'clickhouse',
  PRISMA: 'prisma',
  runQuery: vi.fn((queries: Record<string, () => unknown>) => queries[state.mode]()),
}));

vi.mock('@/lib/prisma', () => ({
  default: { rawQuery: prismaRawQuery, parseFilters: prismaParseFilters },
}));

vi.mock('@/lib/clickhouse', () => ({
  default: { rawQuery: clickhouseRawQuery, parseFilters: clickhouseParseFilters },
}));

const parseFiltersResult = {
  queryParams: { websiteId: 'website-1' },
  filterQuery: 'and website_event.url_path = ANY({{path}})',
  joinSessionQuery: '',
  cohortQuery: '',
};

const parameters = {
  startDate: new Date('2026-05-18T00:00:00.000Z'),
  endDate: new Date('2026-05-19T00:00:00.000Z'),
  steps: 3,
};

const normalize = (sql: string) => sql.replace(/\s+/g, ' ');

beforeEach(() => {
  prismaRawQuery.mockReset().mockResolvedValue([]);
  clickhouseRawQuery.mockReset().mockResolvedValue([]);
  prismaParseFilters.mockReset().mockReturnValue(parseFiltersResult);
  clickhouseParseFilters.mockReset().mockReturnValue(parseFiltersResult);
});

describe.each([
  ['prisma', prismaRawQuery, prismaParseFilters, '{{startStep}}', '{{endStep}}'],
  [
    'clickhouse',
    clickhouseRawQuery,
    clickhouseParseFilters,
    '{startStep:String}',
    '{endStep:String}',
  ],
] as const)('getJourney %s branch', (mode, rawQuery, parseFilters, startParam, endParam) => {
  beforeEach(() => {
    state.mode = mode;
  });

  test('passes the date range and filters to parseFilters and the query', async () => {
    await getJourney('website-1', parameters, { path: '/pricing' });

    expect(parseFilters).toHaveBeenCalledWith(
      expect.objectContaining({
        websiteId: 'website-1',
        path: '/pricing',
        startDate: parameters.startDate,
        endDate: parameters.endDate,
      }),
    );
    expect(rawQuery.mock.calls[0][0]).toContain(parseFiltersResult.filterQuery);
    expect(rawQuery.mock.calls[0][1]).toMatchObject({ websiteId: 'website-1' });
  });

  test('selects one column per step and no more', async () => {
    await getJourney('website-1', parameters, {});

    const sql = rawQuery.mock.calls[0][0];

    expect(sql).toContain('event_number = 1 THEN "event"');
    expect(sql).toContain('event_number = 3 THEN "event" ELSE NULL END) AS e3');
    expect(sql).not.toContain('AS e4');
    expect(normalize(sql)).toContain('group by s.e1, s.e2, s.e3 )');
  });

  test('omits step conditions when no start or end step is given', async () => {
    await getJourney('website-1', parameters, {});

    const sql = rawQuery.mock.calls[0][0];

    expect(sql).not.toContain(startParam);
    expect(sql).not.toContain(endParam);
    expect(rawQuery.mock.calls[0][1]).not.toHaveProperty('startStep');
    expect(rawQuery.mock.calls[0][1]).not.toHaveProperty('endStep');
  });

  test('requires the first step to match the start step', async () => {
    await getJourney('website-1', { ...parameters, startStep: '/' }, {});

    expect(rawQuery.mock.calls[0][0]).toContain(`and e1 = ${startParam}`);
    expect(rawQuery.mock.calls[0][1]).toMatchObject({ startStep: '/' });
  });

  test('accepts a journey that ends on the end step at any position', async () => {
    await getJourney('website-1', { ...parameters, endStep: '/signup' }, {});

    // Either the end step is followed by nothing, or it is the last step shown.
    expect(normalize(rawQuery.mock.calls[0][0])).toContain(
      normalize(`and ((e1 = ${endParam} and e2 is null)
        or (e2 = ${endParam} and e3 is null)
        or (e3 = ${endParam}))`),
    );
    expect(rawQuery.mock.calls[0][1]).toMatchObject({ endStep: '/signup' });
  });

  test('collapses repeated consecutive steps and returns numeric counts', async () => {
    rawQuery.mockResolvedValue([
      { e1: '/', e2: '/', e3: '/pricing', e4: '/', e5: null, e6: null, e7: null, count: '12' },
    ]);

    const result = await getJourney('website-1', { ...parameters, steps: 4 }, {});

    expect(result).toEqual([{ items: ['/', '/pricing', '/', null], count: 12 }]);
  });
});
