/**
 * Async message channel for agent communication.
 * Translated from wonderwall/social_platform/channel.py
 * Uses Promise-based approach instead of asyncio.Queue.
 */
import { v4 as uuidv4 } from 'uuid';

interface ChannelMessage {
  messageId: string;
  actionInfo: unknown;
}

export class Channel {
  private failure?: Error;
  private readonly rejectWaiters = new Set<(error: Error) => void>();

  close(reason: unknown = new Error("Simulation channel closed")): void {
    if (this.failure) return;
    this.failure = reason instanceof Error ? reason : new Error(String(reason));
    for (const reject of this.rejectWaiters) reject(this.failure);
    this.rejectWaiters.clear();
    this.receiveResolvers = [];
    this.sendResolvers.clear();
    this.receiveQueue = [];
    this.sendDict.clear();
  }
  private receiveQueue: ChannelMessage[] = [];
  private receiveResolvers: Array<(msg: ChannelMessage) => void> = [];
  private sendDict: Map<string, ChannelMessage> = new Map();
  private sendResolvers: Map<string, Array<(msg: ChannelMessage) => void>> = new Map();

  /**
   * Receive a message from the queue. Returns a Promise that resolves when
   * a message is available.
   */
  async receiveFrom(): Promise<ChannelMessage> {
    if (this.failure) throw this.failure;
    if (this.receiveQueue.length > 0) {
      return this.receiveQueue.shift()!;
    }
    return new Promise<ChannelMessage>((resolve, reject) => {
      this.rejectWaiters.add(reject);
      this.receiveResolvers.push((message) => { this.rejectWaiters.delete(reject); resolve(message); });
    });
  }

  /**
   * Send a message to the send dictionary.
   */
  async sendTo(message: ChannelMessage): Promise<void> {
    const { messageId } = message;

    // Notify any waiters for this messageId
    const resolvers = this.sendResolvers.get(messageId);
    if (resolvers) {
      for (const resolve of resolvers) {
        resolve(message);
      }
      this.sendResolvers.delete(messageId);
    } else {
      this.sendDict.set(messageId, message);
    }
  }

  /**
   * Write an action to the receive queue.
   */
  async writeToReceiveQueue(actionInfo: unknown): Promise<string> {
    if (this.failure) throw this.failure;
    const messageId = uuidv4();
    const message: ChannelMessage = { messageId, actionInfo };

    if (this.receiveResolvers.length > 0) {
      const resolve = this.receiveResolvers.shift()!;
      resolve(message);
    } else {
      this.receiveQueue.push(message);
    }

    return messageId;
  }

  /**
   * Read a message from the send queue by messageId.
   * Polls until the message is available.
   */
  async readFromSendQueue(messageId: string): Promise<ChannelMessage> {
    if (this.failure) throw this.failure;
    // Check if already available
    if (this.sendDict.has(messageId)) {
      const message = this.sendDict.get(messageId)!;
      this.sendDict.delete(messageId);
      return message;
    }

    // Wait for the message
    return new Promise<ChannelMessage>((resolve, reject) => {
      this.rejectWaiters.add(reject);
      const resolvers = this.sendResolvers.get(messageId) ?? [];
      resolvers.push((message) => { this.rejectWaiters.delete(reject); resolve(message); });
      this.sendResolvers.set(messageId, resolvers);
    });
  }
}
