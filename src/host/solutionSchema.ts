// Fingerprint the expected document shape for saved plans. Scene parsers enforce it on final text.
const text = { type: 'string' };
const array = (items: object) => ({ type: 'array', items });
const indices = array({ type: 'integer' });
const strings = array(text);
function record<T extends Record<string, object>>(properties: T) {
  return {
    type: 'object' as const,
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

const integer = { type: 'integer' };
const anchor = record({ task: text, path: text, side: text, line: integer });

export const solutionSchemas = {
  coding: record({
    groups: array(record({ codes: strings, path: text, line: integer, kind: text, detail: text })),
    summary: text,
    edits: array(record({ path: text, start: integer, end: integer, text })),
  }),
  review: record({
    role: integer,
    covered: indices,
    exceptions: array(record({ group: integer, code: text, verdict: text, detail: text })),
    summary: text,
    checks: array(record({ anchor, detail: text })),
    findings: array(record({ level: text, anchor, message: text })),
    followup: array(record({ issue: integer, fixed: { type: 'boolean' }, detail: text })),
  }),
  solution: record({
    sections: array(record({ title: text, body: text, lines: indices, sources: indices })),
    questions: strings,
  }),
  taskPlan: record({
    batch: strings,
    suspects: array(record({ code: text, source: integer, reason: text })),
    points: array(record({ title: text, lines: indices })),
    tasks: array(
      record({
        id: text,
        title: text,
        goal: text,
        scope: text,
        acceptance: text,
        coordination: text,
        points: indices,
        sections: indices,
        sources: indices,
        codes: strings,
        dependsOn: strings,
      }),
    ),
  }),
};
