#!/usr/bin/env python3
"""Whether what CI checked is enough to deploy on: the jobs of this run, as
GitHub's API lists them, on standard input. Exits 0 and says so, or 1 and why.

    gh api "repos/$REPO/actions/runs/$ID/attempts/$N/jobs?per_page=100" | scripts/ci-gate.py

Every job has to have passed, but for one thing. GitHub gives a Mac when it has
one, and cancels a job that has waited a quarter of an hour for it: that says
nothing about the code, and on 25 December it kept a release whose every check
had passed off the site twice in an afternoon. So a Mac's job that was never
given a machine is let go, and named. One that had a machine and failed, or was
stopped, is not; nor is anything that is not a Mac's.
"""
import json
import sys

# This job, and the one that waits for it.
NOT_CHECKS = {"deploy-ready", "deploy"}


def gate(jobs):
    """(what stops the deploy, the Macs' jobs that never ran)"""
    wrong, unmet, passed = [], [], 0
    for job in jobs:
        name, ended = job["name"], job["conclusion"]
        if name in NOT_CHECKS:
            continue
        if ended == "success":
            passed += 1
        elif ended == "cancelled" and "(macos" in name and not job.get("runner_name") and not job.get("steps"):
            unmet.append(name)
        else:
            wrong.append(f"{name}: {ended or job['status']}")
    if not passed:
        wrong.append("no check passed")
    return wrong, unmet


if __name__ == "__main__":
    listing = json.load(sys.stdin)
    if listing["total_count"] > len(listing["jobs"]):
        sys.exit("the listing is not of every job")
    wrong, unmet = gate(listing["jobs"])
    if wrong:
        sys.exit("not deployed: " + "; ".join(wrong))
    for name in unmet:
        print(f"::warning title=not checked on a Mac::{name} was never given a machine. Everything else passed, so this deploys; run it again from the Actions tab when there is one")
    print("every check that got a machine passed")
