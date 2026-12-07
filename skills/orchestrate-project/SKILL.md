---
name: orchestrate-project
description: "Route a development request into a new-project or existing-project workflow, assemble an ordered agent plan from repo evidence, and execute the approved stages. Use when the user wants to start a project from an idea or spec, or wants ECC to select and coordinate agents for a feature, bug fix, behavior change, or refactor."
metadata:
  origin: ECC
---

# Orchestrate Project

Use one entry point for a new application or work on an existing one. The host
interprets the request and coordinates the agents. The bundled planner validates
the intake and returns the ordered roles and responsibilities without executing
any agents or changing files.

## When to Activate

Use this skill when the user wants ECC to choose the team and order of work
for a project or development request. If the user has already selected a
specific operation skill, follow it directly.

## 1. Inspect and classify

- Resolve the target workspace from the request and pass its absolute path as
  `target`. Inspect its instructions,
  directory structure, source, manifests and tests using read-only tools. A Git
  directory, README or license alone is not evidence of an existing application.
  When a monorepo contains multiple applications, classify the intended target,
  not the repository as a whole. Ask only if the target or intended change
  cannot be determined from the request and evidence.
- Use `greenfield` for a new application from an idea or design document.
  An existing application elsewhere in the tree does not change this when
  the user names a distinct target. If the user supplied a design or PRD, read
  it and pass its verified path as `specPath`. An idea without a PRD can proceed:
  have `planner` produce an initial specification in the conversation.
- Use `existing` for work on a current application. Set `operation` to
  `feature` for a new capability, `change` for an intentional behavior change,
  `fix` for a defect, or `refactor` for a change that preserves behavior. If
  the requested feature already exists, inspect what differs before routing.
- Flag `architecture` when existing work involves structural decisions.
  Set `security` based on the triggers in [orch-pipeline](../orch-pipeline/SKILL.md).
  Pick `reviewers` only for evidence in the affected scope, such as
  `react-reviewer` for React components or `database-reviewer` for DB migrations.
  Use the supported reviewer list in [plan.cjs](scripts/plan.cjs). Topic words
  alone do not establish the stack or security scope.
  For a new project, use the stack selected during planning as evidence and
  rebuild the proposed sequence before presenting it for approval.

## 2. Plan and preview

Run `node <skill-directory>/scripts/plan.cjs` with one JSON object on stdin.
Pass the user's request as data, using a structured stdin input or a temporary
JSON file. Keep request text out of shell source. For example:

```json
{
  "mode": "existing",
  "operation": "feature",
  "request": "Agregar exportación CSV a la página de reportes",
  "target": "/workspace/reporting-app",
  "architecture": false,
  "reviewers": ["react-reviewer"],
  "security": false
}
```

On a host without Node, follow the route and phase rules in the bundled planner
directly. Use the returned sequence as the handoff contract. Complete the
read-only exploration, planning and architectural design in that order, and
have the coordinator incorporate their findings into one plan. Before any
implementation, show the user in their language the chosen workflow, target,
evidence for the route, ordered agents with scoped responsibilities, task
dependencies, acceptance criteria and verification. Mark planning roles already
consulted. Present specific implementation slices and wait for approval. If the
user asked only for a plan, finish after the preview.

## 3. Execute the approved plan

Use the selected operation skill for its implementation and review rules and
[orch-pipeline](../orch-pipeline/SKILL.md) for phase handoffs. Continue from the
approved plan and preserve its scope, agent order and acceptance criteria.
Keep each assignment scoped to the returned `target` and the approved files.
For a greenfield idea, save the approved in-chat specification within the target
before proceeding with the MVP phases, and pass its path in the handoff.
Use the existing spec unchanged if the plan already names one.
For an MVP, implement the first end-to-end slice before the next one. Drive
implementation with `tdd-guide` (or [tdd-workflow](../tdd-workflow/SKILL.md))
and give each reviewer the resulting diff and test evidence.

Dispatch roles with the host's native subagent tool where available. If a
selected role is unavailable, use its agent definition inline when available
and identify the fallback in the preview. If an essential role or tool is
unavailable, explain the blocker and which stage is affected. Never report
inline work as a subagent run.

Own the phase transitions in this entry point. Do not start a nested runner
that plans again or commits inside an iteration. Follow the approved order
and hand each agent the relevant evidence from prior stages. If a discovery
changes the scope or agent sequence materially, show the revised plan. After
review and verification, report the outcome and honor the pipeline's separate
commit confirmation when a commit is requested.

## Anti-Patterns

- Classifying a repository as an existing application based on Git alone.
- Choosing reviewers based on the repository stack without examining the affected code.
- Sending the original request to a second orchestrator and losing the approved scope or order.
