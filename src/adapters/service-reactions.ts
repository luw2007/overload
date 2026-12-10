import type { Database } from "bun:sqlite";
import type { StoredTurn } from "./store";
import type { ChannelAdapter, ChannelAddress } from "./types";

export async function syncConversationReactionsOp(
  db: Database,
  channels: readonly ChannelAdapter[],
): Promise<void> {
  const turns = db
    .query(
      "SELECT t.*,c.address FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id WHERE t.source_message_id IS NOT NULL AND t.reaction_state IN ('pending','active','done_pending')",
    )
    .all() as Array<StoredTurn & { address: string }>;
  for (const turn of turns) {
    try {
      const address = JSON.parse(turn.address) as ChannelAddress;
      const channel = channels.find(
        (value) => value.instanceId === address.instanceId,
      );
      if (!channel?.addReaction || !channel.removeReaction) continue;
      if (turn.reaction_state === "pending") {
        const reactionId = await channel.addReaction(
          turn.source_message_id!,
          "GoGoGo",
        );
        db.run(
          "UPDATE conversation_turns SET received_reaction_id=?,reaction_state=CASE WHEN state IN ('completed','failed','unknown') THEN 'done_pending' ELSE 'active' END WHERE id=? AND reaction_state='pending'",
          [reactionId, turn.id],
        );
      }
      const current = db
        .query(
          "SELECT state,received_reaction_id,reaction_state FROM conversation_turns WHERE id=?",
        )
        .get(turn.id) as Pick<
        StoredTurn,
        "state" | "received_reaction_id" | "reaction_state"
      >;
      if (current.reaction_state === "done_pending") {
        await channel.addReaction(
          turn.source_message_id!,
          current.state === "completed" ? "DONE" : "ERROR",
        );
        if (current.received_reaction_id) {
          await channel.removeReaction(
            turn.source_message_id!,
            current.received_reaction_id,
          );
        }
        db.run(
          "UPDATE conversation_turns SET reaction_state='done' WHERE id=? AND reaction_state='done_pending'",
          [turn.id],
        );
      }
    } catch {
      /* Reaction retries on the next lifecycle sync. */
    }
  }
}
