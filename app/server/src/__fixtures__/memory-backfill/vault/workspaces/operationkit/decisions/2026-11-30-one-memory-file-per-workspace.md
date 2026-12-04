---
title: One memory file per workspace
date: 2026-11-30
objective: 902160
---

# Decision

Keep one SQLite memory file per workspace, so the SQL tool's wall is the file.

## Context

Card #902160 needed a place for the event log. A shared file would need a row filter in every query.
