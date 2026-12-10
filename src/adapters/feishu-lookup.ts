import { ProactiveStore } from "../proactive/store";
import { loadProactiveConfig } from "../proactive/types";
import type { FeishuChannelConfig } from "./feishu-helpers";
import type { FeishuBoundThreadHit } from "./feishu-router";
import { lookupBoundThreadByFeishuId } from "./feishu-v2-ops";
import { lookupOutboundMessage, type OutboundLedgerRow } from "./store";

export function createFeishuOutboundLookup(
  config: FeishuChannelConfig,
): (messageId: string) => OutboundLedgerRow | null {
  if (config.lookupOutbound) return config.lookupOutbound;
  return (id: string) => {
    if (config.db) {
      try {
        return lookupOutboundMessage(config.db, id);
      } catch {
        return null;
      }
    }
    try {
      const cfg = loadProactiveConfig(config.proactiveStateDir, { controlPath: config.controlPath });
      const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
      try {
        return lookupOutboundMessage(store.database, id);
      } finally {
        store.close();
      }
    } catch {
      return null;
    }
  };
}

export function createFeishuBoundThreadLookup(
  config: FeishuChannelConfig,
): (threadId: string) => FeishuBoundThreadHit | null {
  if (config.lookupBoundThread) return config.lookupBoundThread;
  return (tid: string) => {
    if (config.db) {
      try {
        return lookupBoundThreadByFeishuId(config.db, tid);
      } catch {
        return null;
      }
    }
    try {
      const cfg = loadProactiveConfig(config.proactiveStateDir, { controlPath: config.controlPath });
      const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
      try {
        return lookupBoundThreadByFeishuId(store.database, tid);
      } finally {
        store.close();
      }
    } catch {
      return null;
    }
  };
}
