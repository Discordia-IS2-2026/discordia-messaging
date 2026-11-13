import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createActivityRouter } from './activity.js';

const channelId = '11111111-1111-4111-8111-111111111111';
const validBody = {
  serverId: '33333333-3333-4333-8333-333333333333',
  channelIds: [channelId],
  from: '2026-10-23T12:00:00.000Z',
  to: '2026-10-30T12:00:00.000Z',
};

afterEach(() => vi.unstubAllEnvs());

describe('internal message activity', () => {
  it('requires the dedicated service token and validates the interval', async () => {
    vi.stubEnv('ACTIVITY_SERVICE_TOKEN', 'activity-secret');
    const count = vi.fn().mockResolvedValue({ messagesSent: 2, messageIds: ['a', 'b'], activeUserIds: [channelId] });
    const app = express();
    app.use(express.json());
    app.use(createActivityRouter(count));

    await request(app).post('/internal/activity-messages').send(validBody).expect(401);
    await request(app)
      .post('/internal/activity-messages')
      .set('x-internal-token', 'activity-secret')
      .send({ ...validBody, from: validBody.to })
      .expect(400);
    expect(count).not.toHaveBeenCalled();

    const response = await request(app)
      .post('/internal/activity-messages')
      .set('x-internal-token', 'activity-secret')
      .send(validBody)
      .expect(200);
    expect(response.body).toEqual({ messagesSent: 2, messageIds: ['a', 'b'], activeUserIds: [channelId] });
    expect(count).toHaveBeenCalledOnce();
  });
});
