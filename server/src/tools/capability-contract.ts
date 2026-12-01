/** Shared, dependency-free capability contracts. Do not import executors here. */
export type ToolRiskClass = "read_only" | "write" | "money" | "irreversible";
export type CapabilitySensitivity = "read" | "act_internal" | "act_external";
export type ApprovalPolicy = "none" | "required" | "two_phase" | "tool_enforced";

export type CapabilityManifest = {
  exposedTool: string;
  action: string;
  effectiveTool: string;
  risk: ToolRiskClass;
  sensitivity: CapabilitySensitivity;
  approval: ApprovalPolicy;
  idempotency: "none" | "required";
  inputSchema: Record<string, unknown>;
  aliases: readonly string[];
  resultContract: "tool-result-v1";
};

export type ActionResolution =
  | { status: "resolved"; action: string; mode: "explicit" | "inferred" | "default" }
  | { status: "invalid" | "ambiguous"; candidates: string[]; reason: string };

/** Validate the schema subset used by capability inputs, including nested objects/arrays. */
export function validateCapabilityInput(input: unknown, schema: Record<string, unknown>, path = "$"): string[] {
  const errors: string[] = [];
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const matches = (type: unknown): boolean => {
    if (type === "null") return input === null;
    if (type === "array") return Array.isArray(input);
    if (type === "object") return input !== null && typeof input === "object" && !Array.isArray(input);
    if (type === "integer") return typeof input === "number" && Number.isInteger(input);
    if (type === "number") return typeof input === "number" && Number.isFinite(input);
    return typeof input === type;
  };
  if (types.length && !types.some(matches)) return [`${path}: expected ${types.join("|")}`];
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(input))) errors.push(`${path}: invalid enum value`);
  if (typeof input === "string" && typeof schema.minLength === "number" && input.trim().length < schema.minLength) errors.push(`${path}: too short`);
  if (typeof input === "number") {
    if (typeof schema.minimum === "number" && input < schema.minimum) errors.push(`${path}: below minimum`);
    if (typeof schema.exclusiveMinimum === "number" && input <= schema.exclusiveMinimum) errors.push(`${path}: below exclusive minimum`);
    if (typeof schema.maximum === "number" && input > schema.maximum) errors.push(`${path}: above maximum`);
  }
  if (Array.isArray(input) && schema.items && typeof schema.items === "object") {
    if (typeof schema.minItems === "number" && input.length < schema.minItems) errors.push(`${path}: too few items`);
    input.forEach((item, index) => errors.push(...validateCapabilityInput(item, schema.items as Record<string, unknown>, `${path}[${index}]`)));
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const object = input as Record<string, unknown>;
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof key === "string" && (object[key] === undefined || object[key] === null || (typeof object[key] === "string" && !String(object[key]).trim()))) errors.push(`${path}.${key}: required`);
    }
    const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const [key, value] of Object.entries(object)) {
      if (properties[key] && value !== undefined) errors.push(...validateCapabilityInput(value, properties[key], `${path}.${key}`));
      else if (!(key in properties) && schema.additionalProperties === false) errors.push(`${path}.${key}: unexpected property`);
    }
  }
  return errors;
}
