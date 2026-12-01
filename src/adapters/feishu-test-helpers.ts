import type { FeishuChannelConfig } from "./feishu";
import { FeishuChannel } from "./feishu";

type Handler = (value: unknown) => void | Promise<void>;

export class FakeLarkChannel {
  readonly handlers = new Map<string, Handler>();
  readonly sent: Array<{ to: string; input: unknown; options: unknown }> = [];
  readonly updates: Array<{ messageId: string; card: object }> = [];
  readonly edits: Array<{ messageId: string; text: string }> = [];
  readonly originalCards = new Map<string, { chatId: string; card: object }>();
  readonly cardReads: string[] = [];
  updateBarrier: Promise<void> | null = null;
  readonly reactions: Array<{ messageId: string; emojiType: string }> = [];
  readonly removedReactions: Array<{ messageId: string; reactionId: string }> = [];
  connected = false;
  updateError: unknown = null;
  sendError: unknown = null;
  connectPromise: Promise<void> = Promise.resolve();
  on(name: string, handler: Handler) {
    this.handlers.set(name, handler);
    return () => {
      if (this.handlers.get(name) === handler) this.handlers.delete(name);
    };
  }
  async connect() {
    await this.connectPromise;
    this.connected = true;
  }
  async disconnect() {
    this.connected = false;
  }
  async send(to: string, input: unknown, options?: unknown) {
    this.sent.push({ to, input, options });
    if (this.sendError) {
      const error = this.sendError;
      this.sendError = null;
      throw error;
    }
    return { messageId: "sent-1" };
  }
  readonly rawClient = {
    im: {
      v1: {
        message: {
          get: async (payload: { path: { message_id: string } }) => {
            this.cardReads.push(payload.path.message_id);
            const original = this.originalCards.get(payload.path.message_id);
            return { code: 0, data: { items: original ? [{ chat_id: original.chatId, msg_type: "interactive", body: { content: JSON.stringify(original.card) } }] : [] } };
          },
          reply: async (payload: {
            path: { message_id: string };
            data: { msg_type: string; content: string; reply_in_thread: boolean; uuid?: string };
          }) =>
            this.raw(undefined, payload.data, {
              replyTo: payload.path.message_id,
              replyInThread: payload.data.reply_in_thread,
            }),
          create: async (payload: {
            data: { receive_id: string; msg_type: string; content: string; uuid?: string };
          }) => this.raw(payload.data.receive_id, payload.data, {}),
          patch: async () => ({ code: 0 }),
        },
      },
    },
  };
  private async raw(
    to: string | undefined,
    data: { msg_type: string; content: string; uuid?: string },
    options: Record<string, unknown>,
  ) {
    const content = JSON.parse(data.content);
    const input =
      data.msg_type === "interactive"
        ? { card: content }
        : data.msg_type === "post"
          ? { markdown: content.zh_cn.content[0][0].text }
          : { text: content.text };
    const result = await this.send(to as string, input, {
      ...options,
      ...(data.uuid ? { uuid: data.uuid } : {}),
    });
    return { code: 0, data: { message_id: result.messageId } };
  }
  async updateCard(messageId: string, card: object) {
    this.updates.push({ messageId, card });
    if (this.updateBarrier) await this.updateBarrier;
    if (this.updateError) throw this.updateError;
  }
  async editMessage(messageId: string, text: string) {
    this.edits.push({ messageId, text });
  }
  async addReaction(messageId: string, emojiType: string) {
    this.reactions.push({ messageId, emojiType });
    return "reaction-1";
  }
  async removeReaction(messageId: string, reactionId: string) {
    this.removedReactions.push({ messageId, reactionId });
  }
  async emit(name: string, value: unknown) {
    await this.handlers.get(name)?.(value);
  }
}

export function createFeishuTestHarness() {
  let fake!: FakeLarkChannel;
  let factoryOptions: Record<string, unknown> = {};
  const createChannel: NonNullable<FeishuChannelConfig["createChannel"]> = (options) => {
    factoryOptions = options as unknown as Record<string, unknown>;
    fake = new FakeLarkChannel();
    return fake as unknown as ReturnType<NonNullable<FeishuChannelConfig["createChannel"]>>;
  };
  const config: FeishuChannelConfig = {
    appId: "cli_0123456789abcdef",
    appSecret: "secret",
    instanceId: "feishu-main",
    createChannel,
  };
  return {
    config,
    createChannel,
    channel: () => new FeishuChannel(config),
    getFake: () => fake,
    getFactoryOptions: () => factoryOptions,
  };
}

export function raw(eventId = "event-1", tenantId = "tenant-1") {
  return { event_id: eventId, tenant_key: tenantId };
}
