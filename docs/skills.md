# Skills, routines and memory

Ridealong Phase 5 adds persistent local workflows: reusable Markdown skills,
scheduled routines and plain Markdown memory notes. They work in container mode
and Linux host mode and are managed from the viewer, the filesystem, or MCP
tools and resources.

## Storage paths

| Data | Container mode | Host mode (Linux/macOS) |
|---|---|---|
| Skills | `/profile/ridealong/skills/<id>/SKILL.md` | `~/.config/ridealong/skills/<id>/SKILL.md` |
| Routines | `/profile/ridealong/routines/<id>.json` | `~/.config/ridealong/routines/<id>.json` |
| Routine state and lock | `/profile/ridealong/routines/state.json`, `scheduler.lock` | same directory as routines |
| Memory notes | `/profile/ridealong/memory/<key>.md` | `~/.local/state/ridealong/memory/<key>.md` |

`RIDEALONG_PROFILE_DIR` overrides the container profile root. `XDG_CONFIG_HOME`
and `XDG_STATE_HOME` move the host paths. Set `RIDEALONG_SKILLS_DIR` to a data
root directory in either mode to override all three locations at once
(`<root>/skills`, `<root>/routines`, `<root>/memory`).

Writes are atomic: Ridealong writes a temporary file in the same directory,
fsyncs it and renames it over the target. Editing a skill from the viewer or
MCP never leaves a partially written file. Skill and routine ids are validated
against `^[a-z0-9][a-z0-9._-]{0,63}$`; `..`, path separators, NUL bytes and
absolute paths are rejected before any filesystem access.

## Skill format

A skill is a directory named by its id containing `SKILL.md`. It may also
contain `scripts/` and `references/` subdirectories. Those extras are listed in
skill metadata; scripts still run only inside a normal Ridealong session
sandbox with ledger cleanup and policy checks, never directly by the store.

`SKILL.md` is plain Markdown with an optional YAML-style frontmatter block:

```markdown
---
name: Inbox Zero
description: Triage the inbox using saved rules
tags: [email, daily]
strictness: careful
mode: container
---

# Inbox Zero

1. Open the mail app.
2. Triage unread messages.
3. Summarize what needs a reply.
```

Frontmatter fields:

| Field | Values | Default |
|---|---|---|
| `name` | single line string | first Markdown heading, else `Untitled Skill` |
| `description` | single line string | first non-heading body line |
| `tags` | inline list `[a, b]` or block list, or comma-separated string | `[]` |
| `strictness` | `standard`, `careful` or `strict` | `standard` |
| `mode` | `container` or `host` | `container` |

Plain Markdown without frontmatter is accepted; the first heading becomes the
name and the first body line becomes the description. NUL bytes are rejected.
Reading a skill returns its raw Markdown, parsed metadata, a SHA-256 version
etag, timestamps, and the script/reference lists.

Optimistic concurrency: pass `expectedVersion` from a previous read when
writing. A stale version fails with `version_conflict` (HTTP 409 in the viewer)
and the current version etag is returned.

## Routines

A routine is a JSON object stored as `<routines>/<id>.json`:

```json
{
  "id": "morning-check",
  "name": "Morning Check",
  "skillId": "inbox-zero",
  "prompt": "Summarize unread mail",
  "schedule": "0 9 * * 1-5",
  "mode": "container",
  "strictness": "careful",
  "missedRunPolicy": "skip",
  "enabled": true,
  "notify": true
}
```

| Field | Requirement |
|---|---|
| `id` | safe id; must match the stored filename |
| `name` | non-empty string, up to 200 characters |
| `skillId` | optional safe skill id |
| `prompt` | optional non-empty string; at least one of `skillId` or `prompt` is required |
| `schedule` | cron expression, alias or interval (see below) |
| `mode` | `container` (default) or `host` |
| `strictness` | `standard` (default), `careful` or `strict` |
| `missedRunPolicy` | `skip` (default) or `run_once` |
| `enabled` | boolean, default `true` |
| `notify` | boolean, default `true` |

### Schedule syntax

* Standard five-field cron: `minute hour day-of-month month day-of-week`.
  Fields accept `*`, lists (`8,20`), ranges (`1-5`), steps (`*/15`, `0-30/10`)
  and month/weekday names (`jan`..`dec`, `sun`..`sat`). Day-of-week accepts
  `0`/`7` as Sunday, `1` Monday through `6` Saturday.
* Aliases: `@hourly` (`0 * * * *`), `@daily` (`0 0 * * *`), `@weekly`
  (`0 0 * * 0`).
* Intervals: `every 15m` (minutes) or `every 2h` (hours).

Schedules are evaluated in the host's local time. When both day-of-month and
day-of-week are restricted, a day matches if either matches (standard cron
behaviour). `nextRunAt` always computes the next whole minute strictly after
the current time.

### Missed-run policies and concurrency

The scheduler uses a single leader lock (`routines/scheduler.lock`) with a PID,
host, owner token and expiry. Stale locks from a dead process or an expired
lease are recovered on start so a crash does not block future runs. Only the
leader ticks routines, which prevents duplicate runs when a viewer and host
daemon (or two containers) share storage.

* `missedRunPolicy: "skip"` records a `missed_skipped` history entry and moves
  `nextRunAt` forward without catching up.
* `missedRunPolicy: "run_once"` fires a single catch-up run with trigger
  `missed_run_once`, then schedules forward from now.

An overlapping run of the same routine is refused (`routine_already_running`)
and recorded as `skipped_overlap`. Runs receive a normal session id
(`routine-<routineId>-<runId>`), can be cancelled through an AbortSignal, and
record status in bounded per-routine and global history (50 entries). Routine
completion notifies through the existing push/`notify()` path; failures and
policy pauses become Needs you entries. State is persisted atomically in
`routines/state.json` and survives reader/viewer restarts.

## Memory notes

Memory notes are plain Markdown files named `<key>.md` in the memory directory.
Keys match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`; path separators, `..` and NUL
bytes are rejected. There is no required frontmatter. If the note starts with a
`# Heading`, that heading is shown as its title in the viewer.

Session summaries are appended to daily notes named
`sessions-YYYY-MM-DD.md` with UTC timestamped sections and optional links.

Agent memory writes are classified as `filesystem_overwrite` when the note
already exists. Under `strict` policy (and under `careful` with a custom rule)
overwriting an existing note pauses for approval through the viewer. New notes
may be created without overwrite approval. User edits from the viewer or files
are not policy-checked.

## Viewer API

All endpoints use the viewer's existing host allow-list, origin check and token
authentication (`X-Ridealong-Token`, `?token=`, or the cookie). Mutating methods
(`PUT`, `DELETE`) enforce same-origin.

| Method and path | Result |
|---|---|
| `GET /api/skills` | `{ skills: [...] }` |
| `GET /api/skills/:id` | `{ skill }`; 404 if missing, 400 for invalid id |
| `PUT /api/skills/:id` body `{ content, expectedVersion? }` | `{ ok, skill, version }`; 409 on version conflict |
| `DELETE /api/skills/:id` | `{ ok, deleted }` |
| `GET /api/routines` | `{ routines: [...] }` |
| `GET /api/routines/:id` | `{ routine }` |
| `PUT /api/routines/:id` body `{ routine, expectedVersion? }` | validated atomic save; 409 on version conflict |
| `DELETE /api/routines/:id` | `{ ok, deleted }` |
| `GET /api/memory` | `{ notes: [...] }` |
| `GET /api/memory/:key` | `{ note }`; 404 if missing |
| `DELETE /api/memory/:key` | `{ ok, deleted }` |

The viewer's **Skills** panel tab lists saved skills, routines and memory
notes. Users can create, inspect, edit and delete skills, view and delete
routines, and inspect or delete memory notes.

## MCP resources and tools

`initialize` advertises `resources: {}` in server capabilities alongside
`tools: {}`. When saved skills exist, their compact summary is appended to the
MCP `instructions` string. Existing browser instructions and the Hermes
elicitation rule are preserved unchanged.

### Resources

* `resources/list` returns every valid skill as a resource:
  * `uri`: `ridealong://skill/<id>`
  * `name`: skill name
  * `description`: skill description
  * `mimeType`: `text/markdown`
* `resources/read` with `uri: "ridealong://skill/<id>"` returns
  `{ contents: [{ uri, mimeType: "text/markdown", text: "<raw SKILL.md>" }] }`.
  Invalid URIs or missing skills return a JSON-RPC error.

### Tools

All tools are listed in `tools/list` alongside browser and desktop tools:

| Tool | Purpose |
|---|---|
| `ridealong_skill_list` | List skills with metadata, versions, scripts and references |
| `ridealong_skill_read` | Read one skill by id |
| `ridealong_skill_write` | Create or update a skill atomically; optional `expectedVersion` |
| `ridealong_skill_run` | Run a skill in a normal session when a runner is configured |
| `ridealong_routine_list` | List routines and stored versions |
| `ridealong_routine_save` | Create or update a routine; optional `expectedVersion` |
| `ridealong_routine_run` | Run a routine immediately when a scheduler is configured |
| `ridealong_memory_list` | List memory notes and session summaries |
| `ridealong_memory_read` | Read a memory note by key |
| `ridealong_memory_write` | Write a Markdown note; existing notes are overwrite-checked by policy |

Skill and memory tool results are JSON text content. Errors set `isError: true`
and include the error code, for example `version_conflict: ...` or
`invalid_id: ...`. Pending human steering messages are appended to skill tool
results like other tool results. In container mode the MCP bridge resolves
paths from `/profile/ridealong` (or `RIDEALONG_SKILLS_DIR`); in host mode it
uses the XDG host paths above (or `RIDEALONG_SKILLS_DIR`).
