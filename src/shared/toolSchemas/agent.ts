// ── Agent/ask_user tool schemas ──────────────────────────────────────────

export const AGENT_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'spawn_agent',
      description: 'Delegate an independent subtask. Send several spawn calls together to run them in parallel. Use background=true to continue working before the result, and local=true for a short text-only task on a configured local model.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Self-contained task with relevant files, findings, user constraints, expected result and verification. Parent chat history is not copied.' },
          background: { type: 'boolean', description: 'Return the agent ID immediately. For cloud background jobs use a read-only role (researcher by default). Wait only when you need the result.' },
          local: { type: 'boolean', description: 'Use the configured on-device model, with the selected role. Include the needed source text unless local workspace reads are enabled for researcher or reviewer.' },
          role: {
            type: 'string',
            enum: ['researcher', 'deep-researcher', 'editor', 'implementer', 'reviewer'],
            description: 'Sub-agent role determines available tools and built-in system prompt. researcher — read-only code investigation (no edits, no commands); deep-researcher — read-only + web search/HTTP for external research; editor — read + edit files (no run_command, verify via get_diagnostics); implementer — full capabilities (read + edit + run_command, default); reviewer — read-only code review. Choose the most restrictive role that can accomplish the task.',
          },
          isolation: { type: 'string', enum: ['auto', 'worktree', 'none'], description: 'Sub-agent file isolation. auto (default) — worktree only if there is a parallel sub-agent on this workdir, otherwise shared (sees parent WIP); worktree — always a separate git worktree from HEAD (for independent tasks: the sub-agent does not see the parent uncommitted edits, the delta is merged via git apply --3way); none — explicitly write to the parent workdir (only for dependent/read-only tasks). Non-git workdir always falls back to shared.' },
        },
        required: ['task'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_agent_status',
      description: 'Get a subagent status and its result when available. Use wait=true when your next action depends on it. Avoid repeated polling.',
      parameters: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', description: 'Wait for completion of this background subagent.' },
          agent_id: { type: 'string', description: 'Sub-agent ID from the [AGENT:id] marker' },
        },
        required: ['agent_id'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'ask_user',
      description: 'Ask the user clarifying questions and get answers. Use when inputs are insufficient for a quality answer: unclear task scope, need constraints/priorities, choosing between alternatives. Supports different question types (text/choice/yesno), conditional logic (showIf), pre-fill. You can ask up to 5 questions — the user answers one by one (wizard). Do NOT overuse: if you can assume — do it, do not ask. After answers, continue work with the received info in mind.',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            description: 'List of questions (1-5). The user answers one by one (wizard).',
            minItems: 1,
            maxItems: 5,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Question ID. Used for answer mapping and for showIf (conditions of other questions).' },
                question: { type: 'string', description: 'Question text for the user.' },
                header: { type: 'string', description: 'Short heading (optional).' },
                type: {
                  type: 'string',
                  enum: ['text', 'choice', 'yesno'],
                  description: 'Question type. text (default) — free answer. choice — choose from options (radio/checkbox). yesno — Yes/No buttons. If not specified, auto-detect: has options → choice, otherwise text.',
                },
                options: {
                  type: 'array',
                  description: 'Ready answer options (for type=choice).',
                  items: {
                    type: 'object',
                    properties: {
                      value: { type: 'string', description: 'Option value (for mapping).' },
                      label: { type: 'string', description: 'Option display text.' },
                      description: { type: 'string', description: 'Option explanation (optional).' },
                    },
                    required: ['value', 'label'],
                  },
                },
                multiple: { type: 'boolean', description: 'Allow multi-select (only for type=choice).' },
                allowCustom: { type: 'boolean', description: 'Allow a custom answer (default true). Ignored for yesno.' },
                required: { type: 'boolean', description: 'Mandatory question (cannot skip).' },
                placeholder: { type: 'string', description: 'Custom placeholder for the text field (e.g. "port 3000").' },
                helpText: { type: 'string', description: 'Explanation under the question (collapsible block). For extra context.' },
                multiline: { type: 'boolean', description: 'Multi-line field 5+ lines (for descriptive answers).' },
                skipLabel: { type: 'string', description: 'Custom skip button text (default "Skip"). E.g. "I don\'t know", "You decide".' },
                showIf: {
                  type: 'object',
                  description: 'Show condition — the question is hidden until the answer to questionId equals equals. For branching: do not ask about CI if the answer to "need tests" = "no".',
                  properties: {
                    questionId: { type: 'string', description: 'ID of the question whose answer is checked.' },
                    equals: {
                      type: 'string',
                      description: 'Value at which this question is shown. For yesno — "true"/"false".',
                    },
                  },
                  required: ['questionId', 'equals'],
                },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
    },
  },
] as const
