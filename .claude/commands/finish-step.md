Finish Step $ARGUMENTS of docs/PLAN.md.

1. Run every item of the step's done-check. Show the real commands and their real output.
   Never report a check as passed without output.
2. Save run evidence (reconciler reports, alert timestamps, run schedules) under docs/evidence/
   with the step number and date in the file name.
3. Update the Commands section of CLAUDE.md with any new commands.
4. If a requirement-driven default changed, update docs/REQUIREMENTS.md and the ADR to match.
5. Update docs/PROGRESS.md: step status, what was built, open issues, measured numbers that
   the ADR or COST.md will need.
6. If every check passed, commit with message "step-$ARGUMENTS: <summary>".
   If any check failed, do not commit: list what failed and propose the fix.
