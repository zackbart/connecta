import type { JsonSchema } from "../../src/types.js";


const DRAFT = "https://json-schema.org/draft/2020-12/schema";

export const LINEAR_LIST_ISSUE_STATUSES: JsonSchema = {
  type: "object",
  properties: { team: { type: "string", description: "Team name or ID" } },
  required: ["team"],
  $schema: DRAFT,
  additionalProperties: false,
};

export const LINEAR_SAVE_ISSUE: JsonSchema = {
  type: "object",
  properties: {
    id: { description: "Only for updating an existing issue.", type: "string" },
    title: { description: "Issue title (required when creating, unless template is set)", type: "string" },
    patch: {
      description: "Partial edits applied to the current content, in order and atomically.",
      minItems: 1,
      maxItems: 50,
      type: "array",
      items: {
        oneOf: [
          {
            type: "object",
            properties: {
              op: { type: "string", const: "replace" },
              old_string: { type: "string", minLength: 1, description: "Exact text to replace." },
              new_string: { type: "string", description: "Replacement text. Empty string deletes the match" },
              replace_all: { description: "Replace every occurrence instead of requiring a unique match", type: "boolean" },
            },
            required: ["op", "old_string", "new_string"],
          },
          {
            type: "object",
            properties: {
              op: { type: "string", const: "append" },
              text: { type: "string", minLength: 1, description: "Text to insert at the very end of the content" },
            },
            required: ["op", "text"],
          },
        ],
      },
    },
    team: { description: "Team name or ID (required when creating)", type: "string" },
    cycle: { description: "Cycle name, number, or ID. Null to remove", type: ["string", "null"] },
    priority: { description: "0=None, 1=Urgent, 2=High, 3=Medium, 4=Low", type: "number" },
    labels: { description: "Label names or IDs.", type: "array", items: { type: "string" } },
    slaBreachesAt: {
      description: "ISO-8601 timestamp when the SLA will breach. On update, pass null to remove the SLA",
      anyOf: [
        {
          type: "string",
          format: "date-time",
          pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?(?:Z|[+-]\\d\\d:\\d\\d)$",
        },
        { type: "null" },
      ],
    },
    slaType: {
      description: "SLA day counting type: \"all\" or \"onlyBusinessDays\".",
      anyOf: [{ type: "string", enum: ["all", "onlyBusinessDays"] }, { type: "null" }],
    },
    estimate: { description: "Issue estimate value.", type: ["number", "null"] },
    links: {
      description: "Link attachments to add [{url, title}].",
      type: "array",
      items: {
        type: "object",
        properties: {
          url: { type: "string", format: "uri" },
          title: { type: "string", minLength: 1 },
        },
        required: ["url", "title"],
      },
    },
  },
  $schema: DRAFT,
  additionalProperties: false,
};

export const STRIPE_LIST_ACCOUNTS_INPUT: JsonSchema = {
  type: "object",
  properties: {},
};

export const STRIPE_LIST_ACCOUNTS_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          stripe_context: {
            type: "string",
            description: "Value to pass as Stripe-Context tool param when targeting this account, can be account_id or org_id",
          },
          livemode: { type: "boolean", description: "Whether the account is in livemode" },
          name: { type: "string", description: "Name of the account or org" },
        },
        required: ["stripe_context", "livemode"],
      },
    },
  },
  required: ["accounts"],
};

function nested(depth: number): JsonSchema {
  let schema: JsonSchema = { type: "string" };
  for (let level = 0; level < depth; level += 1) {
    schema = { type: "object", properties: { next: schema }, required: ["next"] };
  }
  return schema;
}

export const PATHOLOGICAL_CORPUS: Readonly<Record<string, JsonSchema>> = {
  deepNesting: nested(40),
  hugeEnum: {
    type: "object",
    properties: {
      code: { enum: Array.from({ length: 5_000 }, (_, index) => `code_${index}`) },
    },
    required: ["code"],
  },
  refCycle: {
    $ref: "#/$defs/Node",
    $defs: {
      Node: {
        type: "object",
        properties: {
          value: { type: "string" },
          children: { type: "array", items: { $ref: "#/$defs/Node" } },
        },
        required: ["value"],
      },
    },
  },
  mutualRefCycle: {
    type: "object",
    properties: { a: { $ref: "#/definitions/A" } },
    definitions: {
      A: { type: "object", properties: { b: { $ref: "#/definitions/B" } } },
      B: { type: "object", properties: { a: { $ref: "#/definitions/A" } } },
    },
  },
  unresolvedRef: {
    type: "object",
    properties: { owner: { $ref: "#/$defs/Missing" } },
  },
  composites2020: {
    type: "object",
    properties: {
      point: { type: "array", prefixItems: [{ type: "number" }, { type: "number" }], items: false },
      tagged: { type: "array", prefixItems: [{ const: "tag" }], items: { type: "integer" } },
      shipping: {
        type: "object",
        properties: { method: { enum: ["post", "pickup"] }, address: { type: "string" } },
        if: { properties: { method: { const: "post" } } },
        // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a promise method.
        then: { required: ["address"] },
      },
      billing: {
        type: "object",
        properties: { card: { type: "string" } },
        dependentSchemas: { card: { required: ["cvc"] } },
      },
      tree: { $dynamicRef: "#node" },
      merged: {
        allOf: [
          { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          { type: "object", properties: { name: { type: "string" } } },
        ],
      },
    },
  },
  wideObject: {
    type: "object",
    properties: Object.fromEntries(
      Array.from({ length: 3_000 }, (_, index) => [`field_${index}`, { type: "string" }]),
    ),
  },
  wideUnion: {
    anyOf: Array.from({ length: 3_000 }, (_, index) => ({
      type: "object",
      properties: { [`k${index}`]: { type: "number" } },
    })),
  },
  hostileText: {
    type: "object",
    properties: {
      "*/ evil": {
        type: "string",
        description: "closes */ the comment } ) ] and opens /* another",
      },
      "kebab-key": { type: "string", description: "a) stray bracket" },
      union: {
        type: "array",
        items: {
          oneOf: [
            { type: "object", properties: { x: { type: "string", description: "b) c)" } } },
            { type: "number" },
          ],
        },
      },
      pattern: { type: "string", pattern: "a*/b|c" },
    },
  },
  openApiNullable: {
    type: "object",
    properties: {
      name: { type: "string", nullable: true },
      tags: { type: "array", items: { type: "string" }, nullable: true },
    },
  },
  indexSignature: {
    type: "object",
    properties: { id: { type: "string" } },
    additionalProperties: { type: "integer" },
    required: ["id"],
  },
  booleanSchemas: {
    type: "object",
    properties: { anything: true, nothing: false, bare: {} },
  },
};
