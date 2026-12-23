import { parseStructuredResponse } from '../../../lib/ai/assistant-openai-runtime.js';
import { summaryOutputSchema } from './summary-output.js';
import {
  REQUIREMENTS_SUMMARY_OPERATION,
  REQUIREMENTS_SUMMARY_SCHEMA_NAME,
  requirementsSummaryInstructions,
  serializeSummaryModelInput,
} from './summary-prompt.js';

// The Odin summary's OpenAI call. Provider selection, the production guard for the local
// fixture, and tenant key and model resolution live in
// ../ai/requirements-ai-service.js (createRequirementsAiService exposes summarize()).

export const REQUIREMENTS_SUMMARY_CAPABILITY = 'requirementsSummary';
export const SUMMARY_MAX_OUTPUT_TOKENS = 32_000;

/**
 * One structured-output call for the requirementsSummary capability. `resolveRuntime` is
 * the shared requirements runtime (throws ai_not_configured without a key). Odin sets no
 * deadline of its own: summaries run in the background, and at high reasoning effort one
 * run can take several minutes. Only the OpenAI client's own request timeout applies.
 */
export async function summarizeWithOpenAi({ modelInput, resolveRuntime, tenantId }) {
  const runtime = await resolveRuntime(tenantId, REQUIREMENTS_SUMMARY_CAPABILITY);
  const output = await parseStructuredResponse({
    client: runtime.client,
    input: [{
      content: [{ text: serializeSummaryModelInput(modelInput), type: 'input_text' }],
      role: 'user',
      type: 'message',
    }],
    instructions: requirementsSummaryInstructions,
    // Reasoning tokens count toward this limit. At max effort one topic used 15,671 of them
    // for a 150-token answer (2026-11-29). With 6000, every call ran out before it wrote any
    // text, and the run failed as empty output.
    maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
    model: runtime.settings.model,
    operationName: REQUIREMENTS_SUMMARY_OPERATION,
    reasoningEffort: runtime.settings.reasoningEffort,
    schema: summaryOutputSchema,
    schemaName: REQUIREMENTS_SUMMARY_SCHEMA_NAME,
  });
  return { model: runtime.settings.model, output };
}
