# ext/sip-cli/
> L2 | Parent: ../../AGENTS.md

- `launcher.rs` is the signed macOS launcher. It uses exec to run the adjacent Sip binary in headless mode. The main binary also accepts worker invocations directly.
- `src/main.rs` is the standalone Cargo entry point. It enables the `cli` feature on `sip-native`.
- `tests/packaged.rs` exercises the launcher via a symlink with the actual native module registration hook.
- `tests/agent_exit.rs` checks synthetic agent process cleanup and exit reporting.

The shared command implementation lives in `../sip-native/src/cli/`. Paths below are relative to that directory.

- `mod.rs`: --version 返回应用版本。Handles instant `completions` & `skill` (zero DB boot), enables `sip_native::state::set_headless_cli_mode(true)` (never binds port `41937` or loopback servers), installs Ctrl+C cancellation, drains warm agents and maps semantic exit codes (`0/1/2/3/4/5/130`).
- `exit.rs` & `output.rs`: `Human` / `--json` / `--jsonl` / `--quiet` formatters, streaming `CliProgressSink` (`ProgressEvent::LlmDelta` -> stdout), strict stdout/stderr separation.
- `resolver.rs`: Universal fast target resolver (`-` stdin, local files, `ep:`/`art:`/`book:`, HN/media/Reddit/social/web URLs, `Show:selector`, bare IDs, fuzzy hybrid search).
- `content.rs`: Parallel `ContentBundle` acquisition waterfall prioritizing transcripts/original text/Reddit threads (always fetching transcript BEFORE hydrating derived blobs so `save_transcript` never clears `qiaomu-deep`/`summary`/`zh`), plus head+middle+tail `smart_excerpt()` and grounded prompt builders.
- `cmd/`:
  - `search.rs`: Parallel multi-platform fan-out (`--on`), sorted local search (`hybrid_search_knowledge_sorted`), `ls articles --sort latest|recommended`, `--kind`, `--sort`, `--sub`, and one-shot `--clip-top` / `--sub-top` / `--summarize-top`.
  - `hub.rs`: Flagship `research` (cross-platform cited brief), `digest` (one-shot daily EPUB 3 pipeline -> bookshelf/Kindle/Obsidian), `discover`, `hn`, `sync`, `books` (`list`/`search`/`detail`/`download`/`import`/`note`), `stats`.
  - `fetch.rs`: Fast `fetch`, batch/stdin `clip`, and full `sub` lifecycle (`list`, `preview`, `add`, `remove`/`unsub`, `refresh`, `packs`, `pack-install`, `folder`, `edit`, `import-opml`, `export-opml`).
  - `manage.rs`: `mark`/`triage` (batch read/bookmark/labels/note/triage/fulltext/archive/all-read), `ep` (`show`/`update`), `recommend`/`for-you`.
  - `process.rs`: Streaming `summarize`, `ask` (single or `--library` with `[S1]` citations), `translate`, `transcribe`, `cards`, `briefing`.
  - `pipe.rs`: Single-fetch multi-stage pipeline (`fetch,transcribe,translate,summarize,cards,export`).
  - `do_cmd.rs`: < 1ms deterministic CN/EN omnichannel router + LLM planner fallback.
  - `export.rs`: `epub` (EPUB 3 digest + Kindle push), `export` (`caption`/`highlights`/`obsidian`/`kindle`/`anki`/`opml`/`vocab-csv`/`vocab-anki`/`backup-zip`), `highlight` (`list`/`add`/`edit`/`delete`), `vocab` (`list --filter due|mastered`/`due`/`rate`/`lookup`/`add`/`delete`).
  - `ops.rs`: 状态和 stdio 初始化使用应用版本。Off-runtime safe bridges (`run_capability_off_rt`, `run_rpc_off_rt`), `cap` (`list`/`run` over all official MCP capabilities), `skill` (`claude`/`codex`/`compact`), deduplicated stdio `mcp`, `rpc`, `doctor`.

[PROTOCOL]: Update this header on change, then check AGENTS.md
