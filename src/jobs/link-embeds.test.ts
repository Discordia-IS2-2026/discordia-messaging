import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';
import type { DirectMessage } from '../data/direct.js';
import type { MessageEmbed } from '../data/embeds.js';
import type { Message } from '../data/messages.js';

const mocks = vi.hoisted(() => ({
  unfurl: vi.fn(),
  setMessageEmbeds: vi.fn(),
  setDirectMessageEmbeds: vi.fn(),
  getDirectConversation: vi.fn(),
  getDirectMessage: vi.fn(),
  publishEvent: vi.fn(),
  publishDirectEvent: vi.fn(),
}));

vi.mock('../infra/unfurl.js', () => ({ unfurl: mocks.unfurl }));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));
vi.mock('../events/direct.js', () => ({ publishDirectEvent: mocks.publishDirectEvent }));
vi.mock('../data/messages.js', () => ({
  bucketForMessageId: () => 202611,
  setMessageEmbeds: mocks.setMessageEmbeds,
}));
vi.mock('../data/direct.js', () => ({
  getDirectConversation: mocks.getDirectConversation,
  getDirectMessage: mocks.getDirectMessage,
  setDirectMessageEmbeds: mocks.setDirectMessageEmbeds,
}));

const { resolveEmbeds, scheduleChannelEmbeds, scheduleDirectEmbeds } = await import('./link-embeds.js');

const embedFor = (url: string): MessageEmbed => ({ type: 'link', url, title: `title of ${url}` });

const channelMessage = (overrides: Partial<Message> = {}): Message => ({
  messageId: '6b3e0a40-ca1f-11f0-8de9-0242ac120002',
  channelId: '11111111-2222-3333-4444-555555555555',
  authorId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  content: 'mirá https://a.com y https://b.com',
  mentions: [],
  edited: false,
  deleted: false,
  createdAt: '2026-11-24T10:00:00.000Z',
  reactionsCount: 0,
  ...overrides,
});

const directMessage = (overrides: Partial<DirectMessage> = {}): DirectMessage => ({
  messageId: '6b3e0a40-ca1f-11f0-8de9-0242ac120002',
  conversationId: '99999999-2222-3333-4444-555555555555',
  authorId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  content: 'https://a.com',
  edited: false,
  deleted: false,
  createdAt: '2026-11-24T10:00:00.000Z',
  reactionsCount: 0,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.unfurl.mockImplementation(async (url: string) => embedFor(url));
  mocks.setMessageEmbeds.mockResolvedValue(true);
  mocks.setDirectMessageEmbeds.mockResolvedValue(true);
});

afterEach(() => {
  config.linkPreviews.enabled = true;
});

describe('resolveEmbeds', () => {
  it('keeps the order and drops urls without a preview', async () => {
    mocks.unfurl.mockImplementation(async (url: string) => (url.includes('a.com') ? null : embedFor(url)));
    expect(await resolveEmbeds('https://a.com https://b.com')).toEqual([embedFor('https://b.com/')]);
  });

  it('does not fetch anything without urls', async () => {
    expect(await resolveEmbeds('hola')).toEqual([]);
    expect(mocks.unfurl).not.toHaveBeenCalled();
  });
});

describe('scheduleChannelEmbeds', () => {
  it('stores the embeds and publishes message.updated with them', async () => {
    await scheduleChannelEmbeds(channelMessage(), 'server-1');
    const embeds = [embedFor('https://a.com/'), embedFor('https://b.com/')];
    expect(mocks.setMessageEmbeds).toHaveBeenCalledWith({
      channelId: '11111111-2222-3333-4444-555555555555',
      messageId: '6b3e0a40-ca1f-11f0-8de9-0242ac120002',
      content: 'mirá https://a.com y https://b.com',
      embeds,
    });
    expect(mocks.publishEvent).toHaveBeenCalledWith('message.updated', {
      channelId: '11111111-2222-3333-4444-555555555555',
      bucket: 202611,
      messageId: '6b3e0a40-ca1f-11f0-8de9-0242ac120002',
      authorId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      content: 'mirá https://a.com y https://b.com',
      edited: false,
      deleted: false,
      createdAt: '2026-11-24T10:00:00.000Z',
      embeds,
      serverId: 'server-1',
    });
  });

  it('does nothing when the embeds did not change', async () => {
    await scheduleChannelEmbeds(channelMessage({ content: 'sin links' }));
    await scheduleChannelEmbeds(channelMessage({ content: 'https://a.com', embeds: [embedFor('https://a.com/')] }));
    expect(mocks.setMessageEmbeds).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('clears the embeds when an edit removed the links', async () => {
    await scheduleChannelEmbeds(channelMessage({ content: 'ya no', edited: true, embeds: [embedFor('https://a.com/')] }));
    expect(mocks.setMessageEmbeds).toHaveBeenCalledWith(expect.objectContaining({ embeds: [] }));
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.updated',
      expect.objectContaining({ embeds: [], edited: true }),
    );
  });

  it('does not publish when the message changed meanwhile', async () => {
    mocks.setMessageEmbeds.mockResolvedValue(false);
    await scheduleChannelEmbeds(channelMessage());
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('skips deleted and system messages, and when disabled', async () => {
    await scheduleChannelEmbeds(channelMessage({ deleted: true }));
    await scheduleChannelEmbeds(channelMessage({ system: { type: 'pin', pinnedMessageId: 'x' } }));
    config.linkPreviews.enabled = false;
    await scheduleChannelEmbeds(channelMessage());
    expect(mocks.unfurl).not.toHaveBeenCalled();
  });

  it('never rejects, even if storing fails', async () => {
    mocks.setMessageEmbeds.mockRejectedValue(new Error('cassandra down'));
    await expect(scheduleChannelEmbeds(channelMessage())).resolves.toBeUndefined();
  });

  it('skips messages beyond the concurrency limit', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.unfurl.mockImplementation(async (url: string) => {
      await gate;
      return embedFor(url);
    });
    const running = Array.from({ length: 20 }, () => scheduleChannelEmbeds(channelMessage({ content: 'https://a.com' })));
    release();
    await Promise.all(running);
    expect(mocks.setMessageEmbeds).toHaveBeenCalledTimes(16);
  });
});

describe('scheduleDirectEmbeds', () => {
  it('stores the embeds and publishes dm.updated with the message read again', async () => {
    const conversation = { conversationId: 'c', participantIds: ['a', 'b'] };
    const reread = directMessage({ embeds: [embedFor('https://a.com/')] });
    mocks.getDirectConversation.mockResolvedValue(conversation);
    mocks.getDirectMessage.mockResolvedValue(reread);

    await scheduleDirectEmbeds(directMessage());

    expect(mocks.setDirectMessageEmbeds).toHaveBeenCalledWith({
      conversationId: '99999999-2222-3333-4444-555555555555',
      messageId: '6b3e0a40-ca1f-11f0-8de9-0242ac120002',
      content: 'https://a.com',
      embeds: [embedFor('https://a.com/')],
    });
    expect(mocks.publishDirectEvent).toHaveBeenCalledWith('dm.updated', expect.any(Function));
    const payload = await mocks.publishDirectEvent.mock.calls[0]![1]();
    expect(payload).toEqual({ conversation, message: reread });
  });

  it('does not publish when nothing changed or the message was edited meanwhile', async () => {
    await scheduleDirectEmbeds(directMessage({ content: 'hola' }));
    mocks.setDirectMessageEmbeds.mockResolvedValue(false);
    await scheduleDirectEmbeds(directMessage());
    await scheduleDirectEmbeds(directMessage({ deleted: true }));
    expect(mocks.publishDirectEvent).not.toHaveBeenCalled();
  });
});
