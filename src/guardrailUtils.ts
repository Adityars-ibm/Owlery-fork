export interface BudgetGuardrailStats {
  currentSpend: number;
  currentLimit: number;
  requestedAmount: number | null;
  defaultCeiling: string;
}

/**
 * Extracts spend, ceiling, and optional requested parallel delegation amount
 * from a guardrail_budget approval title/brief, preferring live task spend/limit when provided.
 */
export function getBudgetGuardrailStats(
  title: string,
  brief: string,
  liveSpend?: number,
  liveLimit?: number | null
): BudgetGuardrailStats {
  let currentSpend = typeof liveSpend === 'number' && Number.isFinite(liveSpend) ? liveSpend : NaN;
  let currentLimit =
    typeof liveLimit === 'number' && Number.isFinite(liveLimit) ? liveLimit : NaN;
  let requestedAmount: number | null = null;

  // Match "($15.00 requested / $5.00 left)" or "(15.00 requested / 5.00 left)" for parallel delegation guardrails
  const reqLeftMatch =
    /\$?([0-9]+(?:\.[0-9]+)?)\s*(?:Bobcoins\s*)?requested\s*\/\s*\$?([0-9]+(?:\.[0-9]+)?)\s*(?:Bobcoins\s*)?left/i.exec(title) ??
    /require\s+\*\*\$?([0-9]+(?:\.[0-9]+)?)(?:\s*Bobcoins)?\*\*[\s\S]*?remaining\s+budget\s+\*\*\$?([0-9]+(?:\.[0-9]+)?)(?:\s*Bobcoins)?\*\*/i.exec(brief);

  if (reqLeftMatch) {
    const requested = Number.parseFloat(reqLeftMatch[1]);
    const left = Number.parseFloat(reqLeftMatch[2]);
    if (Number.isFinite(requested) && requested > 0) {
      requestedAmount = requested;
    }
    if (Number.isNaN(currentSpend) && Number.isFinite(currentLimit) && Number.isFinite(left)) {
      currentSpend = Math.max(0, currentLimit - left);
    }
  } else {
    // Match "($12.34 / $10.00)" or "(12.34 / 10.00 Bobcoins)" in title
    const pairMatch = /\(\$?([0-9]+(?:\.[0-9]+)?)\s*\/\s*\$?([0-9]+(?:\.[0-9]+)?)(?:\s*Bobcoins)?\)/i.exec(title);
    if (pairMatch) {
      const a = Number.parseFloat(pairMatch[1]);
      const b = Number.parseFloat(pairMatch[2]);
      if (Number.isNaN(currentSpend) && Number.isFinite(a)) {
        currentSpend = a;
      }
      if (Number.isNaN(currentLimit) && Number.isFinite(b)) {
        currentLimit = b;
      }
    }
  }

  // Fallback: match brief text like "spend (**12.34 Bobcoins**)" / "spend (**$12.34**)" and "ceiling of **10.00 Bobcoins**" / "ceiling of **$10.00**"
  if (Number.isNaN(currentSpend)) {
    const spendMatch = /spend\s*\(\*\*\$?([0-9]+(?:\.[0-9]+)?)(?:\s*Bobcoins)?\*\*\)/i.exec(brief);
    if (spendMatch) currentSpend = Number.parseFloat(spendMatch[1]);
  }
  if (Number.isNaN(currentLimit)) {
    const limitMatch = /ceiling\s+of\s+\*\*\$?([0-9]+(?:\.[0-9]+)?)(?:\s*Bobcoins)?\*\*/i.exec(brief);
    if (limitMatch) currentLimit = Number.parseFloat(limitMatch[1]);
  }

  const safeSpend = Number.isFinite(currentSpend) && currentSpend >= 0 ? currentSpend : 0;
  const safeLimit = Number.isFinite(currentLimit) && currentLimit > 0 ? currentLimit : safeSpend;
  const minHeadroom = requestedAmount !== null ? Math.max(10, requestedAmount) : 10;
  const defaultNum = Math.max(
    Math.ceil(safeSpend + minHeadroom),
    Math.ceil((safeLimit || safeSpend) + 10)
  );

  return {
    currentSpend: safeSpend,
    currentLimit: safeLimit,
    requestedAmount,
    defaultCeiling: String(defaultNum),
  };
}

export function validateBudgetCeiling(
  rawValue: string,
  unlimited: boolean,
  currentSpend: number
): { valid: boolean; parsed: number | undefined; error: string | null } {
  if (unlimited) {
    return { valid: true, parsed: undefined, error: null };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return {
      valid: false,
      parsed: undefined,
      error: `Enter a ceiling above current spend (${currentSpend.toFixed(2)} Bobcoins).`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= currentSpend) {
    return {
      valid: false,
      parsed: undefined,
      error: `New ceiling must be greater than current spend (${currentSpend.toFixed(2)} Bobcoins).`,
    };
  }
  return { valid: true, parsed, error: null };
}
