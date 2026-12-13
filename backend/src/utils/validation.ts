import type { FastifyReply } from "fastify";
import { z } from "zod";
import { isSafeId, type SafeIdOptions } from "./pathSafety.js";

export { z };

export interface ParseSchemaOptions {
  flatError?: boolean;
}

/**
 * Formats a ZodError into a concise, human-readable validation message.
 */
export function formatZodError(err: z.ZodError): string {
  const issues = err.issues;
  if (!issues || issues.length === 0) {
    return "Invalid request payload";
  }

  return issues
    .slice(0, 3)
    .map((issue) => {
      const pathStr = issue.path
        .filter((seg): seg is string | number => typeof seg === "string" || typeof seg === "number")
        .join(".");
      return pathStr ? `${pathStr}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

/**
 * Parses `data` against `schema`. On validation failure, sends HTTP 400
 * preserving the route's error JSON envelope (`{ error: message }` when
 * `flatError: true`, or `{ error: { message } }` otherwise) and returns `null`.
 */
export function parseWithSchema<T>(
  schema: z.ZodType<T>,
  data: unknown,
  reply: FastifyReply,
  options?: ParseSchemaOptions
): T | null {
  const result = schema.safeParse(data);
  if (result.success) {
    return result.data;
  }

  const message = formatZodError(result.error);
  if (options?.flatError) {
    reply.code(400).send({ error: message });
  } else {
    reply.code(400).send({ error: { message } });
  }
  return null;
}

/**
 * Validates a filesystem-safe identifier using `isSafeId` from `pathSafety.ts`.
 */
export function safeIdSchema(label = "ID", options?: SafeIdOptions) {
  return z.string().refine((val) => isSafeId(val, options), {
    message: `Invalid ${label}`,
  });
}

/**
 * Non-empty string schema that trims whitespace and requires at least 1 character.
 */
export function nonEmptyTrimmedString(label = "value") {
  return z.string().trim().min(1, `${label} must be a non-empty string`);
}

/**
 * Non-empty string schema that preserves original whitespace while rejecting blank strings.
 */
export function nonEmptyString(label = "value") {
  return z.string().refine((val) => val.trim().length > 0, {
    message: `${label} must be a non-empty string`,
  });
}

/**
 * Non-empty identifier schema for non-filesystem route parameters.
 */
export function nonEmptyIdSchema(label = "ID") {
  return z.string().min(1, `${label} is required`);
}

export function idParamSchema(label = "ID") {
  return z.object({ id: nonEmptyIdSchema(label) });
}

export function safeIdParamSchema(label = "ID", options?: SafeIdOptions) {
  return z.object({ id: safeIdSchema(label, options) });
}

export const optionalQueryFlagSchema = z.string().optional();
export const nullableStringSchema = z.string().nullable().optional();
export const stringArraySchema = z.array(z.string());
export const stringRecordSchema = z.record(z.string(), z.string());
export const ctxOverflowBehaviorSchema = z.enum(["truncate_middle", "rolling", "stop"]);
export const reasoningInjectionModeSchema = z.enum(["all", "latest", "none"]);
export const workspaceApprovalModeSchema = z.enum(["auto", "ask", "never"]);
export const samplingOverridesSchema = z.object({
  temperature: z.number().finite().nullable().optional(),
  maxTokens: z.number().int().positive().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
});
