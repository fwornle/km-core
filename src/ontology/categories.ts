// The shared upper ontology (KM roadmap P6): seven categories every class of
// every KB maps to. Taken from OKM's upper.json v3, whose roots they are; the
// coding KB's classes name theirs in a `category` field.
//
// A category is not a parent: `extends` merges the parent's relationships
// and properties into the child, which would change what a coding class may
// link to. `category` only says where the class sits in the shared picture,
// so a question can span both KBs ("every Failure", "every System").

export const UPPER_CATEGORIES = {
  System: 'What runs: deployable software, interfaces and the platform it runs on.',
  Workflow: 'How work is defined: workflow definitions, their steps and configurations — not a single run.',
  Execution: 'What ran and when: one concrete run of a workflow or job.',
  Data: 'What goes in and out: recordings, intervals, datasets, metrics, diagnostics.',
  Failure: 'What went wrong: incidents, their symptoms, causes, patterns and resolutions.',
  Knowledge: 'What is documented, decided or learned: documents, decisions, insights, limitations.',
  Organization: 'Who owns or uses something: teams, roles, projects, customer functions.',
} as const;

export type UpperCategory = keyof typeof UPPER_CATEGORIES;

export function isUpperCategory(name: unknown): name is UpperCategory {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(UPPER_CATEGORIES, name);
}
