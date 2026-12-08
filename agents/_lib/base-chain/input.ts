import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";

/** The caller's input: an object with one 0x address under `key` (any case; a wrong checksum is refused). Never the zero address. */
export function addressInput(key: string, what: string) {
  return z.object({ [key]: z.unknown() }).transform((v, ctx): Record<string, Address> => {
    const raw = (v as Record<string, unknown>)[key];
    if (typeof raw !== "string" || !isAddress(raw, { strict: false })) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${key} must be ${what} (a 0x address)`, path: [key] });
      return z.NEVER;
    }
    if (/^0x0{40}$/i.test(raw)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${key} must not be the zero address`, path: [key] });
      return z.NEVER;
    }
    return { [key]: getAddress(raw.toLowerCase()) };
  });
}

/** A list of addresses for a setting: trimmed, checksummed, no duplicates. */
export const addressList = (max: number) =>
  z
    .array(z.string().trim().refine((a) => isAddress(a, { strict: false }) && !/^0x0{40}$/i.test(a), "a 0x token address"))
    .max(max)
    .transform((list) => [...new Set(list.map((a) => getAddress(a.toLowerCase())))]);
