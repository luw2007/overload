import { COORDINATOR_TOOL_ALLOWLIST } from "../personal-agent/coordinator-profile";

type ToolDefinition = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;
};

type CoordinatorExtensionApi = {
  registerTool: (tool: ToolDefinition) => void;
  setActiveTools: (names: string[]) => void;
  getAllTools: () => Array<{ name: string }>;
  on: (event: string, handler: (event: Record<string, unknown>) => unknown) => void;
};

const string = { type: "string" };

export default function coordinatorExtension(pi: CoordinatorExtensionApi): void {
  const endpoint = process.env.OVERLOAD_COORDINATOR_ENDPOINT;
  const token = process.env.OVERLOAD_COORDINATOR_TOKEN;
  const workId = process.env.OVERLOAD_COORDINATOR_WORK_ID;
  if (!endpoint || !token || !workId) throw new Error("coordinator_binding_required");

  const definitions = [
    {
      name: "dispatch_topic",
      description:
        "Dispatch one bounded worker task or topic under the operator-approved Work. The server validates authority and deduplicates request_id.",
      properties: {
        request_id: string,
        title: string,
        repo: string,
        base_ref: string,
        kind: { type: "string", enum: ["ship", "scout"] },
        scope: { type: "object" },
        acceptance: { type: "array", items: string },
        action: string,
        topic_id: string,
        instruction: string,
      },
      required: [],
    },
    {
      name: "query_topic_status",
      description:
        "Read persisted child/topic status, attempts, and review evidence. Do not poll repeatedly; actionable transitions wake this session.",
      properties: {
        topic_id: string,
        action: string,
      },
      required: [],
    },
    {
      name: "propose_memory_patch",
      description:
        "Propose a personal memory update or request final operator delivery acceptance after reviewing evidence. Never merge, push, or declare completion yourself.",
      properties: {
        summary: string,
        action: string,
        target: string,
        content: string,
      },
      required: [],
    },
    {
      name: "ask_owner_choice",
      description:
        "Present a bounded structured choice to the Owner when an operator decision is required.",
      properties: {
        question: string,
        options: { type: "array", items: string },
        recommendation: string,
      },
      required: ["question", "options"],
    },
    {
      name: "request_security_gate",
      description:
        "Request an explicit Owner security gate approval before any high-risk external side effect.",
      properties: {
        action_summary: string,
        canonical_target: string,
        risk_reason: string,
      },
      required: ["action_summary", "canonical_target"],
    },
    {
      name: "query_schedule_claims",
      description:
        "Query scheduled reminders/upcoming claims or record evidence-based review verdicts.",
      properties: {
        action: string,
        task_id: string,
        attempt_id: string,
        state: string,
        verdict: { type: "string", enum: ["accept", "rework", "escalate"] },
        reason: string,
        evidence: {
          type: "array",
          items: {
            type: "object",
            properties: { path: string, sha256: string },
            required: ["path", "sha256"],
          },
        },
      },
      required: [],
    },
  ];

  // INV-01: Strictly enforce the 6-tool Coordinator allowlist; never expand active tools beyond it.
  const allowlist = new Set<string>(COORDINATOR_TOOL_ALLOWLIST);
  const filteredDefinitions = definitions.filter((d) => allowlist.has(d.name));

  for (const definition of filteredDefinitions) {
    pi.registerTool({
      name: definition.name,
      label: definition.name,
      description: definition.description,
      parameters: {
        type: "object",
        properties: definition.properties,
        required: definition.required,
        additionalProperties: false,
      },
      async execute(id, params) {
        const response = await fetch(endpoint + "/" + definition.name, {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...params, work_id: workId, tool_call_id: id }),
          signal: AbortSignal.timeout(30000),
        });
        const text = await response.text();
        return {
          content: [{ type: "text", text }],
          ...(!response.ok ? { isError: true } : {}),
        };
      },
    });
  }

  pi.on("session_start", () => {
    const active = pi
      .getAllTools()
      .filter((tool) => allowlist.has(tool.name.trim().toLowerCase()))
      .map((tool) => tool.name);
    if (active.length > 0) {
      pi.setActiveTools(active);
    }
  });

  pi.on("before_agent_start", (event) => ({
    systemPrompt:
      String(event.systemPrompt ?? "") +
      "\nYou are the delivery owner of the bound Overload Work. Operate strictly within the 6 allowlisted Coordinator tools (dispatch_topic, query_topic_status, propose_memory_patch, ask_owner_choice, request_security_gate, query_schedule_claims). Delegate changes through dispatch_topic, supervise only actionable events via query_topic_status, independently inspect evidence before recording verdicts via query_schedule_claims, and request human final acceptance through propose_memory_patch. Ordinary worker progress must not interrupt the operator. Never use shell or external agents to bypass these tools. Never claim a worker report or a queued request is a verified result.",
  }));
}
