# Changelog

## 1.1.0 — 2026-12-13

Codex sessions can use the queue. A Codex plugin (`.codex-plugin/`, `codex/mcp.mjs`) gives Codex
agents `attention_publish`, `attention_status` and `attention_resolve` on the same local queue
as Claude Code, one lane per Codex thread. You answer Codex cards from the pane in any Claude Code
session (All lanes) or through a broker; the answer reaches the Codex thread in the result of its
next Needs Attention call. This first Codex release has no hooks: answers wait for the agent's next
call, end-of-turn questions don't become cards, and an action card is withdrawn rather than closed
as verified. The `attention_publish` schema now lives in `store/tools.mjs`, shared by both hosts.

## 1.0.0 — 2026-12-13

The first public release. One queue of cards for everything your Claude Code sessions wait on
you for, answered from a pane in any session; action cards close only after the session reruns
its check. Includes the local SQLite store, turn-end detection with the invented samples in
`tests/samples/`, and the three places a team fits it to its own tools: the world (links and
priorities), the sink (reporting) and the edge (a broker that carries cards off the machine).
