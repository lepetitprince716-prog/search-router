import { capDecision, DECISION_CALL_CAP_MS, type DecisionEngine } from "../decision/engine.ts";
import type { Page } from "../outcome.ts";
import { looksLikeHtml, neutralizeWindows, screenPage, screenTitle } from "../sanitize/page.ts";

export interface ScreenedRead {
  title: string | null;
  text: string;
  /** Rewrites made in the title and the text, by the deterministic layers and by the screening call. */
  neutralized: number;
}

/**
 * A page as `read` hands it over (SPEC "Untrusted text"), before it is cut to `max_chars`. Windows the scan found
 * suspicious go to the decision model in one screening call; what the deterministic layers did stands whatever the
 * model answers, or when it is off, fails or does not answer.
 */
export async function screenRead(page: Page, decision: DecisionEngine | undefined): Promise<ScreenedRead> {
  const title = page.title === null ? null : screenTitle(page.title);
  const body = screenPage(page.text, { html: looksLikeHtml(page.text) });
  let text = body.text;
  let neutralized = body.neutralized + (title?.neutralized ?? 0);
  const screen = decision?.enabled() === true ? decision.screen?.bind(decision) : undefined;
  if (body.windows.length > 0 && screen !== undefined) {
    const verdict = await capDecision((signal) => screen(body.windows.map((w) => w.text), signal), DECISION_CALL_CAP_MS);
    if (verdict !== null) {
      const judged = neutralizeWindows(text, body.windows, verdict.verdicts);
      text = judged.text;
      neutralized += judged.neutralized;
    }
  }
  return { title: title === null ? null : title.text || null, text, neutralized };
}
