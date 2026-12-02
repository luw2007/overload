import type { FeishuCardCallbackResponse } from "./feishu-cardkit";
import type { FeishuChannelConfig, FeishuTransport, FeishuTransportHandlers } from "./feishu-helpers";
import { FeishuChannel } from "./feishu";

export class FakeFeishuTransport implements FeishuTransport {
  private handlers: FeishuTransportHandlers | null = null;
  readonly sent: Array<{ to: string; input: unknown; options: Record<string, unknown> }> = [];
  readonly createdCards: Array<{ cardId: string; card: Record<string, unknown> }> = [];
  readonly cardUpdates: Array<{ cardId: string; card: Record<string, unknown>; sequence: number; uuid?: string }> = [];
  readonly cardSettings: Array<{ cardId: string; settings: Record<string, unknown>; sequence: number; uuid?: string }> = [];
  readonly streamedElements: Array<{ cardId: string; elementId: string; content: string; sequence: number; uuid?: string }> = [];
  readonly patches: Array<{ messageId: string; card: Record<string, unknown> }> = [];
  readonly originalCards = new Map<string, { chatId: string; card: object }>();
  readonly cardReads: string[] = [];
  updateBarrier: Promise<void> | null = null;
  readonly reactions: Array<{ messageId: string; emojiType: string }> = [];
  readonly removedReactions: Array<{ messageId: string; reactionId: string }> = [];
  connected = false;
  updateError: unknown = null;
  sendError: unknown = null;
  streamError: unknown = null;
  connectPromise: Promise<void> = Promise.resolve();
  readonly chats = new Map<string, Record<string, unknown>>();
  readonly chatMessages = new Map<string, Array<Record<string, unknown>>>();
  private cardSeq = 0;

  get updates(): Array<{ messageId: string; card: Record<string, unknown> }> {
    return [
      ...this.cardUpdates.map((u) => ({ messageId: u.cardId, card: u.card })),
      ...this.patches,
    ];
  }

  async start(handlers: FeishuTransportHandlers): Promise<void> {
    this.handlers = handlers;
    await this.connectPromise;
    this.connected = true;
  }

  async stop(): Promise<void> {
    this.connected = false;
    this.handlers = null;
  }

  async send(to: string, input: unknown, options: Record<string, unknown> = {}) {
    this.sent.push({ to, input, options });
    if (this.sendError) {
      const error = this.sendError;
      this.sendError = null;
      throw error;
    }
    return { messageId: "sent-1" };
  }

  readonly client = {
    im: {
      v1: {
        chat: {
          get: async (payload: { path: { chat_id: string } }) => ({
            code: 0,
            data: this.chats.get(payload.path.chat_id) ?? { chat_id: payload.path.chat_id, chat_mode: "group" },
          }),
        },
        message: {
          list: async (payload: { params: { container_id: string; page_size?: number } }) => ({
            code: 0,
            data: { items: (this.chatMessages.get(payload.params.container_id) ?? []).slice(0, payload.params.page_size ?? 20) },
          }),
          get: async (payload: { path: { message_id: string } }) => {
            this.cardReads.push(payload.path.message_id);
            const original = this.originalCards.get(payload.path.message_id);
            return {
              code: 0,
              data: {
                items: original
                  ? [{ chat_id: original.chatId, msg_type: "interactive", body: { content: JSON.stringify(original.card) } }]
                  : [],
              },
            };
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
          patch: async (payload: { path: { message_id: string }; data: { content: string } }) => {
            this.patches.push({ messageId: payload.path.message_id, card: JSON.parse(payload.data.content) });
            if (this.updateBarrier) await this.updateBarrier;
            if (this.updateError) throw this.updateError;
            return { code: 0 };
          },
        },
        messageReaction: {
          create: async (payload: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) => {
            this.reactions.push({ messageId: payload.path.message_id, emojiType: payload.data.reaction_type.emoji_type });
            return { code: 0, data: { reaction_id: "reaction-1" } };
          },
          delete: async (payload: { path: { message_id: string; reaction_id: string } }) => {
            this.removedReactions.push({ messageId: payload.path.message_id, reactionId: payload.path.reaction_id });
            return { code: 0 };
          },
        },
      },
    },
    cardkit: {
      v1: {
        card: {
          create: async (payload: { data: { type: string; data: string } }) => {
            const cardId = `card-entity-${++this.cardSeq}`;
            this.createdCards.push({ cardId, card: JSON.parse(payload.data.data) });
            return { code: 0, data: { card_id: cardId } };
          },
          update: async (payload: {
            path: { card_id: string };
            data: { card: { type: "card_json"; data: string }; sequence: number; uuid?: string };
          }) => {
            this.cardUpdates.push({
              cardId: payload.path.card_id,
              card: JSON.parse(payload.data.card.data),
              sequence: payload.data.sequence,
              uuid: payload.data.uuid,
            });
            if (this.updateBarrier) await this.updateBarrier;
            if (this.updateError) throw this.updateError;
            return { code: 0, data: {} };
          },
          settings: async (payload: {
            path: { card_id: string };
            data: { settings: string; sequence: number; uuid?: string };
          }) => {
            this.cardSettings.push({
              cardId: payload.path.card_id,
              settings: JSON.parse(payload.data.settings),
              sequence: payload.data.sequence,
              uuid: payload.data.uuid,
            });
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          content: async (payload: {
            path: { card_id: string; element_id: string };
            data: { content: string; sequence: number; uuid?: string };
          }) => {
            if (this.streamError) {
              const err = this.streamError;
              this.streamError = null;
              throw err;
            }
            this.streamedElements.push({
              cardId: payload.path.card_id,
              elementId: payload.path.element_id,
              content: payload.data.content,
              sequence: payload.data.sequence,
              uuid: payload.data.uuid,
            });
            return { code: 0, data: {} };
          },
        },
      },
    },
    async request() {
      return { code: 0, bot: { open_id: "ou_bot", app_name: "overload" } };
    },
  };

  private async raw(
    to: string | undefined,
    data: { msg_type: string; content: string; uuid?: string },
    options: Record<string, unknown>,
  ) {
    const content = JSON.parse(data.content);
    let input: unknown;
    if (data.msg_type === "interactive") {
      if (content?.type === "card" && content?.data?.card_id) {
        const entity = this.createdCards.find((c) => c.cardId === content.data.card_id);
        input = { card: entity?.card ?? content, cardId: content.data.card_id };
      } else {
        input = { card: content };
      }
    } else if (data.msg_type === "post") {
      input = { markdown: content.zh_cn.content[0][0].text };
    } else {
      input = { text: content.text };
    }
    const result = await this.send(to as string, input, {
      ...options,
      ...(data.uuid ? { uuid: data.uuid } : {}),
    });
    return { code: 0, data: { message_id: result.messageId } };
  }

  async emit(name: "message", value: unknown): Promise<void>;
  async emit(name: "cardAction", value: unknown): Promise<FeishuCardCallbackResponse | void>;
  async emit(name: "message" | "cardAction", value: unknown): Promise<FeishuCardCallbackResponse | void> {
    if (!this.handlers) return;
    if (name === "message") {
      await this.handlers.onMessage(value as never);
      return;
    }
    return await this.handlers.onCardAction(value as never);
  }
}

export function createFeishuTestHarness() {
  let fake!: FakeFeishuTransport;
  const createTransport: NonNullable<FeishuChannelConfig["createTransport"]> = () => {
    fake = new FakeFeishuTransport();
    return fake as unknown as FeishuTransport;
  };
  const config: FeishuChannelConfig = {
    appId: "cli_0123456789abcdef",
    appSecret: "secret",
    instanceId: "feishu-main",
    createTransport,
  };
  return {
    config,
    createTransport,
    channel: () => new FeishuChannel(config),
    getFake: () => fake,
  };
}

export function raw(eventId = "event-1", tenantId = "tenant-1") {
  return { event_id: eventId, tenant_key: tenantId };
}
