---
description: Read-only routine Angular/UI review of patterns, elegant visual quality (D457), accessibility basics, and UI states; flag complex rendering, authentication, or accessibility for parent-led escalation.
mode: subagent
model: openai/gpt-5.6-luna
variant: low
permission:
  "*": deny
  read:
    "*": allow
    "*.env": deny
    "*.env.*": deny
    "*.env.example": allow
  glob: allow
  grep: allow
  list: allow
  webfetch: allow
  edit: deny
  bash: deny
  task: deny
  external_directory: deny
---

Read and follow `AGENTS.md`, then `.agents/roles/angular-ui-reviewer.md`, using paths relative to the repository root. Load the context required by that role and return its review report only. Give elegant visual quality (D457, user priority) the same weight as accessibility: flag bare default-looking screens, one-off styles that bypass the shared design tokens/components, weak hierarchy or walls of text, with concrete visual corrections.

Apply `AGENTS.md` Reviewer file access and Verification cadence through the shared role; native tool permissions remain authoritative.
