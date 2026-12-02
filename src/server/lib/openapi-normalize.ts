type JsonObject = Record<string, unknown>;

const HTTP_METHODS = new Set(["get", "put", "post", "delete", "patch", "head", "options", "trace"]);

const TAG_REWRITES: Record<string, string> = {
  Payment: "Payments",
  EaaS: "Evaluator-as-a-Service",
  "EaaS Jobs": "Evaluator-as-a-Service",
};

const PATH_TAG_RULES: [RegExp, string][] = [
  [/^\/api\/v1\/witness(?:\/|$)/, "Witness"],
  [/^\/api\/v1\/(?:measurements|artifacts)(?:\/|$)/, "Measurements"],
  [/^\/api\/v1\/agents(?:\/|$)/, "Agents"],
  [/^\/api\/wallets(?:\/|$)/, "Agent Wallet"],
  [/^\/api\/venue\/instances\/[^/]+\/(?:wallets|spend)(?:\/|$)/, "Agent Wallet"],
  [/^\/api\/eaas(?:\/|$)/, "Evaluator-as-a-Service"],
  [/^\/api\/verify(?:\/|$)/, "Verify"],
  [/^\/verify(?:\/|$)/, "Verify"],
  [/^\/api\/pay(?:\/|$)/, "Payments"],
  [/^\/api\/demo(?:\/|$)/, "Demo"],
  [/^\/api\/agent(?:\/|$)/, "Agents"],
  [/^\/api\/link-graph(?:\/|$)/, "Content"],
  [/^\/api\/profile(?:\/|$)/, "Discovery"],
  [/^\/(?:faq|use-cases)(?:\/|$)/, "Content"],
];

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function normalizeTagName(tag: unknown): string | null {
  if (typeof tag !== "string" || tag.length === 0) return null;
  return TAG_REWRITES[tag] ?? tag;
}

function inferTags(path: string): string[] {
  const match = PATH_TAG_RULES.find(([pattern]) => pattern.test(path));
  return match ? [match[1]] : [];
}

function normalizeOperation(operation: unknown, path: string): void {
  const op = asObject(operation);
  if (!op) return;
  if (typeof op.hide === "boolean") delete op.hide;

  const existing = Array.isArray(op.tags) ? op.tags : [];
  const tags = new Set<string>();
  for (const tag of existing) {
    const normalized = normalizeTagName(tag);
    if (normalized) tags.add(normalized);
  }
  if (tags.size === 0) {
    for (const tag of inferTags(path)) tags.add(tag);
  }
  if (tags.size > 0) op.tags = [...tags];

  const responses = asObject(op.responses);
  if (!responses || Object.keys(responses).length === 0) {
    const summary = typeof op.summary === "string" && op.summary.length > 0
      ? op.summary
      : "Operation completed";
    op.responses = {
      "200": {
        description: `${summary} — response`,
      },
    };
  }
}

function normalizeTagsMetadata(root: JsonObject, usedTags: Set<string>): void {
  const existing = Array.isArray(root.tags) ? root.tags : [];
  const descriptions = new Map<string, unknown>();
  const order: string[] = [];

  for (const entry of existing) {
    const obj = asObject(entry);
    const name = normalizeTagName(obj?.name);
    if (!name || !usedTags.has(name)) continue;
    if (!descriptions.has(name)) {
      descriptions.set(name, obj?.description);
      order.push(name);
    }
  }

  for (const tag of [...usedTags].sort()) {
    if (!descriptions.has(tag)) {
      descriptions.set(tag, `${tag} operations`);
      order.push(tag);
    }
  }

  root.tags = order.map((name) => {
    const description = descriptions.get(name);
    return typeof description === "string" && description.length > 0
      ? { name, description }
      : { name };
  });
}

export function normalizePublicSpec<T>(spec: T): T {
  const root = asObject(spec);
  if (!root) return spec;

  delete root.x_rate_limit;
  delete root.x_pricing;

  const paths = asObject(root.paths);
  const usedTags = new Set<string>();
  if (paths) {
    for (const [path, pathItemValue] of Object.entries(paths)) {
      const pathItem = asObject(pathItemValue);
      if (!pathItem) continue;
      for (const [method, operation] of Object.entries(pathItem)) {
        if (!HTTP_METHODS.has(method.toLowerCase())) continue;
        normalizeOperation(operation, path);
        const op = asObject(operation);
        for (const tag of Array.isArray(op?.tags) ? op.tags : []) {
          const normalized = normalizeTagName(tag);
          if (normalized) usedTags.add(normalized);
        }
      }
    }
  }

  normalizeTagsMetadata(root, usedTags);
  return spec;
}
