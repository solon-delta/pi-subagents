# Context

The terms this repository uses. Use the term as it stands here, in code, in a
comment, in a test name and in an issue.

## The model of a child

A child run starts on one model. Four terms name the values that decide it.

- **Agent file model** — the `model` key of an agent file. A full `provider/id`
  reference, a bare model id, or absent. A human writes it, so it can name a
  model that the provider settings of the session do not serve.
- **Active model** — the model that the session of the parent runs now. It comes
  from `ctx.model` as `provider/id`, and a launch reads it again every time,
  because the user can switch the model between two turns.
- **Available models** — every model with working auth, from
  `ctx.modelRegistry.getAvailable()`, each one as `provider/id`. A launch reads
  this list again too.
- **Effective model** — the model the child really runs. `effectiveModel` in
  `src/dispatch.ts` picks it from the three values above, and `run.json` records
  it. An agent file model that no available model matches gives the active model
  here, so a wrong reference never fails the start of a child.
