# Hunting bugs with scree

You are hunting for bugs in code you didn't write. A run that passes has found nothing. It hasn't
shown the code is right. Each round below either finds a failure or reaches code that no run has
reached before.

## The rules

1. **Never weaken a property to make it pass.** A failing property is a finding, or the property is
   wrong. Decide which before you change anything, and say why in the report.
2. **Generators produce valid inputs by construction.** Don't use `assume` to filter invalid values
   after drawing them. `scree check` must pass before a run counts, because a failure on an input
   the code never promised to accept is noise.
3. **No fix without a failing test.** Keep the replay (`SCREE_REPLAY=seed:path`) and the shrunk
   counterexample, and write the regression test before the fix.
4. **A clean run means you change the test, not the verdict.** Aim the generator at what wasn't
   reached, or strengthen the oracle.
5. **Report, don't file.** Nothing goes upstream (issues, PRs, comments) unless the person asks.

## Oracles, strongest first

- **A model.** A simple reference implementation the real one must agree with on every operation
  sequence. This is the strongest oracle, and it's how most real bugs are found.
- **Round trips.** `decode(encode(x))` equals `x`. Parsing what was printed gives back the value.
- **Invariants.** What must hold after any history: balances sum to zero, a sequence never goes
  backwards, an ask has at most one answer.
- **Metamorphic relations.** Renaming, reordering independent steps or splitting a batch must not
  change the outcome.
- **No crash.** An exception, a 500 or a timeout on valid input. This is the weakest oracle, but it
  costs nothing to add.

## The loop

1. **Run with coverage.** For example,
   `SCREE_INCLUDE='/src/.*\.ts$' SCREE_REPORT=run.json bun test --preload scree/bun <test>`. Use
   `node --import scree/node` under Node, and the `scree/vite` plugin under vitest.
2. **Read the gaps.** `scree gaps run.json` lists the functions with the most unreached branches,
   along with each property's discards and failures. Ignore code the property can't reach by design,
   such as other entry points or error paths behind I/O it doesn't fake.
3. **Aim.** For each gap, find the input that reaches it and change the generator so it draws that
   input often:
   - Add the missing case to a `oneOf`.
   - Raise a `frequency` weight.
   - Allow a longer sequence.
   - Draw values that collide, such as the same id twice or a reference to an earlier step.

   Collisions reach more code than random values do. Generic search can't find them, so they're your
   job.

4. **Verify the generator.** `scree check` passes on every generator and schema the modules in
   `scree.json` export.
5. **Score the round.** `scree gain baseline.json run.json` counts the branches the new run reached
   and the baseline didn't. It exits 0 only when that count is higher than the number of branches
   the new run lost. Keep the change when it gains. Then make the new run the next baseline.
6. **Triage every failure** with the table below.

## Triage

| Verdict       | Meaning                                                                                      | Action                                                                         |
| ------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| bug           | Valid input, and the code breaks a promise it makes (in its types, docs, schema or callers). | Report it with the replay and the shrunk counterexample. Write a failing test. |
| invalid input | The generator drew something the code never accepts.                                         | Fix the generator (rule 2). Not a finding.                                     |
| oracle wrong  | The property expects something the code never promised.                                      | Fix the property, and say what it now asserts and why.                         |
| known         | Already reported or tracked.                                                                 | Link it.                                                                       |
| unclear       | The spec doesn't say.                                                                        | Report it as a question for the owner. Don't guess.                            |

## The report

End a hunt with one report. Start with a one-line bottom line: what was found, or that nothing was
found after reaching N more branches. Then include:

- Each finding, with its verdict, replay, shrunk counterexample, and the promise it breaks, cited to
  code.
- Coverage before and after (`scree gain`), and the gaps that remain, with the reason each is
  unreachable or not worth reaching.
- The generator changes that paid off.

## Lessons

When the repository uses kypp, claim what the next hunt would otherwise rediscover:

- which oracle found bugs where,
- which generator shapes reached which code,
- which gaps are unreachable by design.

Claim each one under a short subject, with the run as evidence. Don't claim status. Git and the
report already hold it.

## Best of k

`pillbox dispatch` can run the loop as k workers, each proposing a generator change, with a rubric
as the reward:

```text
generators hold :: bunx scree check
reaches new code :: SCREE_INCLUDE='/src/.*\.ts$' SCREE_REPORT=/tmp/run.json bun test --preload scree/bun <test> ; bunx scree gain .scree/baseline.json /tmp/run.json
```

Protect the baseline (`--protect .scree/`) so a worker can't move its own goalposts. The reward
counts reached branches. It doesn't count failures, because only triage can tell a bug from an
invalid input.
