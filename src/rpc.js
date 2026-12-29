import { Rpc } from "@opencode/plugin/rpc"

export const WhiteboardRpc = Rpc.define({
  id: "whiteboard",
  methods: {
    info: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          url: { type: "string" },
          urls: { type: "array", items: { type: "string" } },
          dataDir: { type: "string" },
        },
        required: ["url", "urls", "dataDir"],
        additionalProperties: false,
      },
    },
    pending: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          uploads: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                sessionId: { type: "string" },
                annotations: { type: "array", items: { type: "string" } },
                createdAt: { type: "number" },
              },
              required: ["id", "sessionId", "annotations", "createdAt"],
              additionalProperties: false,
            },
          },
        },
        required: ["uploads"],
        additionalProperties: false,
      },
    },
    drop: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          uploadID: { type: "string" },
        },
        required: ["sessionID", "uploadID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          count: { type: "number" },
        },
        required: ["sessionID", "count"],
        additionalProperties: false,
      },
    },
  },
})
