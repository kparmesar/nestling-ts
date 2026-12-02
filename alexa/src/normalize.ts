// Turns spoken slot values into the values Nestling stores

export type NappyType = "Wet" | "Dirty" | "Both";
export type Side = "Left" | "Right" | "Both";

export function normalizeNappyType(spoken: string | undefined): NappyType {
  switch (spoken?.trim().toLowerCase()) {
    case "dirty":
    case "poo":
    case "poop":
    case "soiled":
    case "number two":
      return "Dirty";
    case "both":
    case "mixed":
    case "wet and dirty":
    case "dirty and wet":
    case "wee and poo":
    case "pee and poo":
      return "Both";
    default:
      return "Wet";
  }
}

export function normalizeSide(spoken: string | undefined): Side {
  switch (spoken?.trim().toLowerCase()) {
    case "left":
    case "left side":
      return "Left";
    case "right":
    case "right side":
      return "Right";
    default:
      return "Both";
  }
}

/** "wet", "dirty" or "wet and dirty" */
export function spokenNappyType(type: NappyType): string {
  return type === "Both" ? "wet and dirty" : type.toLowerCase();
}

/** "left side", "right side" or "both sides" */
export function spokenSide(side: Side): string {
  return side === "Both" ? "both sides" : `${side.toLowerCase()} side`;
}

const OUNCES = new Set(["oz", "ounce", "ounces", "fluid ounce", "fluid ounces"]);

/**
 * Bottle amount in ml: undefined when no amount was given, null when it was not a number
 * above 0 (Alexa sends "?" when it did not hear one). 1 oz is about 30 ml.
 */
export function bottleMl(amount: string | undefined, unit: string | undefined): number | null | undefined {
  if (!amount) return undefined;
  const value = parseFloat(amount);
  if (!Number.isFinite(value) || value <= 0) return null;
  return OUNCES.has(unit?.trim().toLowerCase() ?? "") ? Math.round(value * 30) : value;
}
