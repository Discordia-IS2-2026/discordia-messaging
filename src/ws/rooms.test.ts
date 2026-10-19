import { describe, expect, it } from 'vitest';

import { userRoom } from './rooms.js';

describe('userRoom', () => {
  it('prefija el userId para no colisionar con un room de canal (channelId pelado)', () => {
    expect(userRoom('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe(
      'user:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    );
  });
});
