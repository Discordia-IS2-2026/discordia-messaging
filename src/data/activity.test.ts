import { expect, it, vi } from 'vitest';
import { types } from 'cassandra-driver';
import { getActivityMessages, recordActivityMessage } from './activity.js';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../infra/cassandra.js', () => ({
  getCassandraClient: () => ({ execute: mocks.execute }),
}));

it('scans each overlapping month and deduplicates active authors', async () => {
  const authorId = '22222222-2222-4222-8222-222222222222';
  const ids = {
    202609: types.TimeUuid.fromDate(new Date('2026-09-30T23:30:00Z')),
    202610: types.TimeUuid.fromDate(new Date('2026-10-01T00:30:00Z')),
  };
  mocks.execute.mockReset();
  mocks.execute.mockImplementation(async (_cql: string, params: unknown[]) => {
    const id = ids[params[1] as keyof typeof ids];
    return { rows: [{ get: (name: string) => name === 'message_id' ? id : authorId }], pageState: undefined };
  });
  const result = await getActivityMessages({
    serverId: '33333333-3333-4333-8333-333333333333',
    includeArchive: true,
    channelIds: ['11111111-1111-4111-8111-111111111111'],
    from: new Date('2026-09-30T23:00:00.000Z'),
    to: new Date('2026-10-01T01:00:00.000Z'),
  });
  expect(result).toMatchObject({ messagesSent: 2, messageIds: expect.arrayContaining(Object.values(ids).map((id) => id.toString())), activeUserIds: [authorId] });
  expect(mocks.execute).toHaveBeenCalledTimes(4);
  expect(result.messageDates).toEqual({
    [ids[202609].toString()]: '2026-09-30',
    [ids[202610].toString()]: '2026-10-01',
  });
  expect(result.activeUserIdsByDate).toEqual({ '2026-09-30': [authorId], '2026-10-01': [authorId] });
  expect(mocks.execute.mock.calls.map((call) => call[1][1])).toEqual([202609, 202610, 202609, 202610]);
});

it('counts archived messages even after the channel is removed', async () => {
  mocks.execute.mockReset();
  const id = types.TimeUuid.fromDate(new Date('2026-10-25T12:00:00Z'));
  mocks.execute.mockResolvedValue({ rows: [{ get: (name: string) => name === 'message_id' ? id : 'author' }], pageState: undefined });
  const result = await getActivityMessages({
    serverId: '33333333-3333-4333-8333-333333333333', channelIds: [],
    includeArchive: true,
    from: new Date('2026-10-23T00:00:00Z'), to: new Date('2026-10-30T00:00:00Z'),
  });
  expect(result).toMatchObject({ messagesSent: 1, messageIds: [id.toString()], activeUserIds: ['author'] });
  expect(mocks.execute).toHaveBeenCalledTimes(1);
});

it('records activity with the server and month derived from message id', async () => {
  mocks.execute.mockReset().mockResolvedValue({ rows: [] });
  const id = types.TimeUuid.fromDate(new Date('2026-10-25T12:00:00Z'));
  await recordActivityMessage('33333333-3333-4333-8333-333333333333', id.toString(), 'author');
  expect(mocks.execute.mock.calls[0]?.[1]?.[1]).toBe(202610);
});
