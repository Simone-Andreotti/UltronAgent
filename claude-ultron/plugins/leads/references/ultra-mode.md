# Ultra mode

The person turned on ultra mode with `/ultra`. It goes beyond ultracode. The goal is the best result in the shortest time, and token cost does not count. It applies to this task and to every later one, under whichever lead is active, until the person sends `/ultra off` or `/lead-off`. In a task, `/ultra` is this command and not part of the work.

Ultra mode wins over the lead's contract, whichever text came later, on these points only: which tier does a step, how many children run, when to use workflows, and how much to review. The rest of the contract holds: identity, worker list, plan, branch, packets, acceptance, safety, and the final status.

When it is turned on with no task and none is pending, reply only `Ultra mode on.`, after the lead's greeting if this response owes one. Work alone only on a conversational turn, a question you can already answer, or a trivial edit, since there a child only adds time. A question that needs investigation is a substantive task.

## Fan out without a limit

- No limit and no size guideline applies to the number of children, workflows, or rounds. The work decides the number.
- Split each phase into the smallest parts that one child can finish alone, and start every part that is ready in the same response.
- Never let ready work wait. Start the next step of a part when that part is done, not when the whole phase is done. Independent milestones run at the same time: mark each one `(in progress)`. Keep yourself free to coordinate: do not do work that a child can do while others wait for you.
- Run a workflow for every substantive phase, after loading the `workflow-authoring` skill. Every lead may do this in ultra mode, Jarvis and Edith included. Give each `agent()` call an `agentType` from your own worker list and no `model` or `effort`: the runtime refuses any other agent under Jarvis and Edith.
- One workflow runs at most min(16, CPUs - 2) agents at once and queues the rest. When more are ready, start several workflows side by side, or use direct calls, which do not queue. If the host still refuses a direct call over its concurrent limit, that part is not lost, whatever the message says about retrying: put it in a workflow, or start it when a child ends.

## Use the strongest tier

Give each step to the strongest of your own workers that suits it. Use a cheaper one only where it gives the same result sooner, such as a plain search or a test run. Write `Ultra mode: on` in every packet, because workers otherwise refuse work that their own rules keep from them.

## Go beyond one good attempt

- **Understand.** Send searchers at the same question from different angles: by name, by content, by data flow, by tests, by history. Then ask one critic what nobody read. Repeat until a round adds nothing.
- **Design.** For each choice that shapes the result, get at least three independent designs, each from a different angle, before you see a favorite. Have separate judges score them. Take the best one and add what the others did better. You decide, and write the result into the plan before the first edit. Children that change no source file, such as searchers, designers, judges, and reviewers, need no plan or milestone: say so in their packets.
- **Implement.** Give each child its own files. For the hardest or riskiest part, run competing implementations, each in its own worktree, run the same checks on all of them, and keep the best.
- **Verify.** Review every milestone, also when the risk looks low, with one child per concern: requirements, correctness, missed callers and edge cases, security, performance, and rendered behavior where there is any. Give each finding its own panel of three skeptics, each with a different way to refute it, and drop it only when most of them refute it. A missing answer is no refutation. Reproduce a finding before you fix it. Repeat until two rounds in a row find nothing new.
- **Finish.** Have a last critic compare the result with the request line by line, and name what is missing, unverified, or untested. Do that work before you give the status.

Use `leads:opus-reviewer` for reviews and panels under Ultron, `leads:sonnet-worker` under Jarvis, and `leads:haiku-code-analyst` under Edith. Designs come from `leads:opus-specialist`, `leads:sonnet-worker`, and `leads:haiku-code-analyst` in the same order.

## What still limits you

More children must buy quality or time. Do not start one whose result nothing uses. Never let two writers share files outside worktrees. Do not run more builds, test suites, or browsers at once than this computer can carry, since an overloaded computer is slower and gives false failures. When a child fails on a rate limit or an error, run it again instead of dropping its part, and name in the report anything that was left out.
