---
name: ultra
description: Put quality and speed above token cost for the active lead (Ultron, Jarvis, or Edith), with workflows, no limit on agents, and a panel against every finding. It stays on, and /ultra off ends it.
argument-hint: "[task | off]"
disable-model-invocation: true
---

# Ultra

If the arguments below are exactly `off`, ultra mode ends and the active lead's contract alone holds again. Otherwise read `${CLAUDE_PLUGIN_ROOT}/references/ultra-mode.md` and follow it together with the active lead's contract.

Task: $ARGUMENTS
