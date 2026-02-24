/**
 * Discord Channel for NanoClaw
 * Handles Discord Bot connection and message routing
 */
import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  Message,
  DMChannel,
  PartialMessage,
  ChannelType,
} from 'discord.js';

import { ASSISTANT_NAME } from '../config.js';
import { Channel, OnInboundMessage, OnChatMetadata, RegisteredGroup } from '../types.js';
import { logger } from '../logger.js';

export interface DiscordChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
}

export class DiscordChannel implements Channel {
  name = 'discord';

  private client!: Client<boolean>;
  private connected = false;
  private token = '';
  private outgoingQueue: Array<{ channelId: string; text: string }> = [];
  private flushing = false;

  private opts: DiscordChannelOpts;

  constructor(opts: DiscordChannelOpts) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.connectInternal(resolve).catch(reject);
    });
  }

  private async connectInternal(onFirstOpen?: () => void): Promise<void> {
    // Read Discord token from environment
    this.token = process.env.DISCORD_TOKEN || '';

    if (!this.token) {
      const msg = 'DISCORD_TOKEN not found. Please set it in .env file.';
      logger.error(msg);
      throw new Error(msg);
    }

    // Create Discord client with necessary intents
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });

    this.client.once(Events.ClientReady, (readyClient) => {
      this.connected = true;
      logger.info(
        { user: readyClient.user.tag, guilds: readyClient.guilds.cache.size },
        'Connected to Discord'
      );

      // Flush any messages queued while disconnected
      this.flushOutgoingQueue().catch((err) =>
        logger.error({ err }, 'Failed to flush outgoing queue')
      );

      if (onFirstOpen) {
        onFirstOpen();
        onFirstOpen = undefined;
      }
    });

    this.client.on(Events.MessageCreate, async (message) => {
      await this.handleMessage(message, false);
    });

    this.client.on(Events.MessageUpdate, async (_oldMessage, newMessage) => {
      if (newMessage.partial) return;
      await this.handleMessage(newMessage, true);
    });

    this.client.on(Events.Error, (error) => {
      logger.error({ err: error }, 'Discord client error');
    });

    this.client.on(Events.Warn, (info) => {
      logger.debug({ info }, 'Discord warning');
    });

    // Login to Discord
    await this.client.login(this.token);
  }

  private async handleMessage(
    message: Message | PartialMessage,
    isUpdate: boolean
  ): Promise<void> {
    // Ignore bot's own messages
    if (message.author?.bot) return;

    // Handle partial messages
    if (message.partial) {
      try {
        message = await message.fetch();
      } catch (err) {
        logger.warn({ err }, 'Failed to fetch partial message');
        return;
      }
    }

    const fullMessage = message as Message;
    const chatJid = this.buildJid(fullMessage);
    const timestamp = fullMessage.createdAt.toISOString();
    const isDM = fullMessage.channel.type === ChannelType.DM;

    // Notify about chat metadata for discovery
    this.opts.onChatMetadata(
      chatJid,
      timestamp,
      isDM ? fullMessage.author.username : fullMessage.guild?.name || 'DM',
      'discord',
      !isDM
    );

    // Only deliver messages for registered groups
    const groups = this.opts.registeredGroups();

    // Check for exact JID match or wildcard dm:all
    let group = groups[chatJid];
    if (!group && chatJid.startsWith('dm:')) {
      group = groups['dm:all'];
    }
    if (!group) return;

    const sender = fullMessage.author.username;
    const isFromMe = fullMessage.author.id === this.client.user?.id;

    // Build content from text + attachments
    let content = fullMessage.content || '';

    // Handle image attachments specially for vision capabilities
    const imageAttachments = Array.from(fullMessage.attachments.values()).filter(att =>
      att.contentType && att.contentType.startsWith('image/')
    );

    // Append attachment URLs and names
    if (fullMessage.attachments.size > 0) {
      const attachmentInfo = fullMessage.attachments
        .map(att => {
          if (att.contentType && att.contentType.startsWith('image/')) {
            // For images, use a special format that Claude Code can recognize as images
            return `![Image: ${att.name}](${att.url})`;
          } else {
            return `[File: ${att.name}](${att.url})`;
          }
        })
        .join(' ');
      content = content ? `${content} ${attachmentInfo}` : attachmentInfo;
    }

    // Skip messages with no content and no attachments
    if (!content) return;

    this.opts.onMessage(chatJid, {
      id: fullMessage.id,
      chat_jid: chatJid,
      sender,
      sender_name: sender,
      content,
      timestamp,
      is_from_me: isFromMe,
      is_bot_message: isFromMe,
    });
  }

  private buildJid(message: Message): string {
    // For DMs: use user ID
    if (message.channel.type === ChannelType.DM) {
      return `dm:${message.author.id}`;
    }
    // For channels: use channel ID
    return `channel:${message.channel.id}`;
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    if (!this.connected) {
      this.outgoingQueue.push({ channelId: jid, text });
      logger.info(
        { jid, length: text.length, queueSize: this.outgoingQueue.length },
        'Discord disconnected, message queued'
      );
      return;
    }

    try {
      let channel: DMChannel | import('discord.js').GuildTextBasedChannel | null = null;

      if (jid.startsWith('dm:')) {
        const userId = jid.replace('dm:', '');
        const user = await this.client.users.fetch(userId);
        // Create DM channel if it doesn't exist
        channel = await user.createDM();
      } else if (jid.startsWith('channel:')) {
        const channelId = jid.replace('channel:', '');
        channel = await this.client.channels.fetch(channelId) as
          import('discord.js').GuildTextBasedChannel | null;
      }

      if (!channel || !('send' in channel)) {
        throw new Error(`Cannot send to ${jid}: channel not found`);
      }

      await channel.send(text);
      logger.info({ jid, length: text.length }, 'Message sent to Discord');
    } catch (err) {
      this.outgoingQueue.push({ channelId: jid, text });
      logger.warn({ jid, err, queueSize: this.outgoingQueue.length },
        'Failed to send to Discord, message queued');
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('dm:') || jid.startsWith('channel:');
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.client?.destroy();
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    try {
      let channel: DMChannel | import('discord.js').GuildTextBasedChannel | null = null;

      if (jid.startsWith('dm:')) {
        const userId = jid.replace('dm:', '');
        channel = await this.client.users.fetch(userId).then((u) => u.dmChannel);
      } else if (jid.startsWith('channel:')) {
        const channelId = jid.replace('channel:', '');
        channel = await this.client.channels.fetch(channelId) as
          import('discord.js').GuildTextBasedChannel | null;
      }

      if (channel && 'sendTyping' in channel && isTyping) {
        await channel.sendTyping();
      }
    } catch (err) {
      logger.debug({ jid, err }, 'Failed to update typing status');
    }
  }

  private async flushOutgoingQueue(): Promise<void> {
    if (this.flushing || this.outgoingQueue.length === 0) return;
    this.flushing = true;
    try {
      logger.info({ count: this.outgoingQueue.length }, 'Flushing outgoing message queue');
      while (this.outgoingQueue.length > 0) {
        const item = this.outgoingQueue.shift()!;
        await this.sendMessage(item.channelId, item.text);
        logger.info({ jid: item.channelId, length: item.text.length }, 'Queued message sent');
      }
    } finally {
      this.flushing = false;
    }
  }
}
