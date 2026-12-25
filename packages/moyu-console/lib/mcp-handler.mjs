const MCP_PROTOCOL_VERSION = "2025-03-26";
const MCP_SERVER_INFO = {
  name: "moyu-hub",
  version: "1.0.0",
};

const MCP_TOOLS = [
  {
    name: "moyu_recall",
    description:
      "Fast (<20ms) recall across Moyu Hub knowledge vaults. Returns ranked conclusions, causal links, and top verbatim evidence.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Bilingual CJK or English search query.",
        },
        top: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          default: 5,
          description: "Max number of ranked hits to return (default: 5).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "moyu_search",
    description:
      "Multi-source hourglass search across Parallel, Exa, GitHub, HN, and arXiv using Hub API keys, with automatic vault cache reuse.",
    inputSchema: {
      type: "object",
      properties: {
        objective: {
          type: "string",
          description: "Natural language research goal or question.",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "1-4 orthogonal short English queries.",
        },
        entities: {
          type: "array",
          items: { type: "string" },
          description: "Explicit entities or owner/repo names for GitHub/HN.",
        },
        sources: {
          type: "string",
          description: "Comma-separated channels (web,github,hn,arxiv; default: web,github,hn).",
        },
        noReuse: {
          type: "boolean",
          description: "Disable automatic local vault cache reuse.",
        },
      },
      required: ["objective"],
    },
  },
  {
    name: "moyu_qgraph",
    description:
      "Inspect question-graph vaults on the Moyu Hub: list vaults, read compact index, compute topological wave plan, emit rediscovery prompt, emit zero-network recompile prompt, emit O(1) pivot seed, or preview cross-vault reuse.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["vaults", "index", "plan", "prompt", "recompile", "pivot", "reuse-check"],
          description: "Question-graph action to execute.",
        },
        slug: {
          type: "string",
          description: "Vault slug (required for index, plan, prompt, recompile, pivot, reuse-check).",
        },
        node: {
          type: "string",
          description: "Optional focal node ID for pivot, prompt, or recompile (e.g. Q2).",
        },
        mode: {
          type: "string",
          enum: ["rediscover", "fast"],
          description: "Optional prompt/recompile mode (default: rediscover).",
        },
        allowSim: {
          type: "boolean",
          description: "Allow isolated [Synthetic Simulation] scripts in prompt output.",
        },
        budgetMin: {
          type: "integer",
          minimum: 5,
          description: "Optional node timebox budget in minutes for prompt/recompile output.",
        },
      },
      required: ["action"],
    },
  },
];

const ALLOWED_QGRAPH_ACTIONS = new Set(["vaults", "index", "plan", "prompt", "recompile", "pivot", "reuse-check"]);

function rpcResult(id, result) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  };
}

function rpcErrorResponse(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export function createMcpHandler(hubRpc) {
  async function handleRequest(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return {
        statusCode: 400,
        body: rpcErrorResponse(null, -32600, "Invalid Request: expected JSON-RPC 2.0 object."),
      };
    }

    const { jsonrpc, id, method, params } = payload;
    if (jsonrpc !== "2.0" || typeof method !== "string" || !method) {
      return {
        statusCode: 400,
        body: rpcErrorResponse(id, -32600, 'Invalid Request: "jsonrpc" must be "2.0" and "method" must be a string.'),
      };
    }

    // Notifications (no id)
    if (method === "notifications/initialized" || (method.startsWith("notifications/") && id === undefined)) {
      return { statusCode: 202, body: null };
    }

    if (method === "initialize") {
      const requestedVersion = typeof params?.protocolVersion === "string" && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : MCP_PROTOCOL_VERSION;
      return {
        statusCode: 200,
        body: rpcResult(id, {
          protocolVersion: requestedVersion,
          serverInfo: MCP_SERVER_INFO,
          capabilities: {
            tools: {},
          },
        }),
      };
    }

    if (method === "ping") {
      return { statusCode: 200, body: rpcResult(id, {}) };
    }

    if (method === "tools/list") {
      return {
        statusCode: 200,
        body: rpcResult(id, {
          tools: MCP_TOOLS,
        }),
      };
    }

    if (method === "tools/call") {
      const toolName = String(params?.name || "").trim();
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

      try {
        let rpcRes;
        if (toolName === "moyu_recall") {
          rpcRes = hubRpc.handleRecall({
            query: args.query,
            top: args.top,
          });
        } else if (toolName === "moyu_search") {
          rpcRes = await hubRpc.handleSearch({
            subcommand: "search",
            objective: args.objective,
            queries: args.queries,
            entities: args.entities,
            sources: args.sources,
            noReuse: args.noReuse,
          });
        } else if (toolName === "moyu_qgraph") {
          const action = String(args.action || "").trim().toLowerCase();
          if (!ALLOWED_QGRAPH_ACTIONS.has(action)) {
            return {
              statusCode: 200,
              body: rpcErrorResponse(
                id,
                -32602,
                `Invalid moyu_qgraph action "${action}". Expected one of: ${Array.from(ALLOWED_QGRAPH_ACTIONS).join(", ")}.`,
              ),
            };
          }
          rpcRes = await hubRpc.handleQgraph({
            subcommand: action,
            slug: args.slug,
            node: args.node,
            ...(args.mode ? { mode: args.mode } : {}),
            ...(args.allowSim !== undefined ? { allowSim: Boolean(args.allowSim) } : {}),
            ...(args.budgetMin !== undefined ? { budgetMin: Number(args.budgetMin) } : {}),
          });
        } else {
          return {
            statusCode: 200,
            body: rpcErrorResponse(id, -32602, `Unknown tool: ${toolName}`),
          };
        }

        const resultObj = rpcRes?.body ?? { ok: false, error: "Empty tool response" };
        return {
          statusCode: 200,
          body: rpcResult(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify(resultObj),
              },
            ],
            ...(resultObj?.ok === false ? { isError: true } : {}),
          }),
        };
      } catch (err) {
        const errPayload = err?.payload || {
          ok: false,
          error: err instanceof Error ? err.message : String(err || "Tool execution failed"),
        };
        return {
          statusCode: 200,
          body: rpcResult(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify(errPayload),
              },
            ],
            isError: true,
          }),
        };
      }
    }

    return {
      statusCode: 200,
      body: rpcErrorResponse(id, -32601, `Method not found: ${method}`),
    };
  }

  return {
    handleRequest,
  };
}
