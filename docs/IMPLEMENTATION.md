# OpenAI Studio Implementation Specification

## Status And Authority

- Status: implemented current behavior and approved constraints.
- Last meaningful update: 2026-10-08, latest-user-message editing and resend.
- Last verified against code and tests: 2026-10-11.

This document is authoritative for intended application behavior, architecture,
interfaces, invariants, failure handling, and security constraints. Code and
tests remain authoritative evidence for what the current build actually does.
Resolve a mismatch rather than silently treating either side as aspirational.

Use [README.md](../README.md) for setup, operation, deployment, and user-facing
safety guidance. Use [AGENTS.md](../AGENTS.md) for task routing, repository
working rules, commands, and the definition of done. This specification contains
no approved-but-unimplemented roadmap items unless a section labels them
explicitly.

## Goals And Non-Goals

OpenAI Studio is intended to:

- provide a React and TypeScript client for the OpenAI Responses API as a
  web/PWA application and an Electron desktop application;
- stream independent conversations directly from OpenAI while keeping different
  chats usable concurrently;
- keep workspace state durable in client-managed storage, with strict runtime
  validation and recoverable publication;
- support portable, integrity-checked backup, merge, restore, and limited undo;
- group recurring work into locally canonical projects whose chats share live
  instructions and reusable source configuration without sharing transcripts;
- make key handling, remote data transmission, response storage, and archive
  sensitivity visible to the user.

The following are explicit current design boundaries or excluded formats:

- The direct-client architecture has no application server, shared deployment
  key, user authentication service, or server-owned workspace. A shared key is
  outside this design and would require moving API calls behind an authenticated
  server.
- The PWA is not a local inference application. Its shell can be cached, but
  model requests require connectivity.
- Retired JSON workspace exports and per-file `.bak` recovery are not supported
  portable formats. Portable transfer uses the verified ZIP format; local
  recovery uses complete immutable generations and action-specific recovery
  archives.

## User-Visible Workflows

### Conversations

Submitting a message adds a user turn, an assistant placeholder, and a
`pendingRequest` record to workspace state, marks the session for immediate
persistence, and launches the streamed request. The placeholder snapshots the
configured display name in `message.modelName`, so historical answer labels do
not change when the model catalog changes.

One request may run per session. Requests in different sessions may run at the
same time, and completion is routed back to the originating session even if the
user selects another chat. A response can be stopped, a failed turn can be
retried, and the latest answer can be regenerated. Stop retains the available
partial output with `stopped` status. A chat's busy state belongs to the
response operation that set it, so a send stopped while its attachments were
still staging can neither start a response nor clear the busy state of the
send that replaced it. A dropped connection, including a mobile
page suspended by the OS while a response streams, resumes the same response
once the page is visible and online again instead of failing the turn, whether
or not the browser reports the drop. Stream
failure retains useful partial output with an error state instead of deleting
the turn. Partial aggregate
text, output-index/phase messages, and reasoning are accumulated by one
per-request stream state and checkpointed atomically for frame flushes, page
suspension, explicit stop, failure, and Electron close.

The latest user message can be edited inline and resent while its session is
idle and the workspace is writable. Cancel leaves history untouched. Save &
resend preserves that message's ID and attachments, replaces its text, discards
the following assistant answer, and starts a new request with a new assistant
placeholder. Empty text requires an attachment. Earlier turns stay unchanged;
there is no branching or undo. The request uses the retained preceding answer's
response ID (or local history), never the discarded answer's ID. The edit and
pending marker are saved immediately through the same lifecycle as regeneration;
a failed resend retains the corrected prompt and a retryable failed answer.
The edited user message receives the resend timestamp. Enter inserts a newline;
Ctrl+Enter or Cmd+Enter saves and resends, and Escape cancels and restores focus
to the edit button. Keyboard submission is suppressed during IME composition.
An accepted resend scrolls to the bottom and follows the replacement response.
Switching chats discards an unsubmitted edit without changing composer drafts.

The writer saves the background response ID immediately when it arrives.
After startup or a writer change, it retrieves pending runs by ID. It converts
requests missing an ID to retryable failures. Reader tabs leave pending runs
alone. A recovered run keeps the original assistant ID, model label, effort,
and partial output until the terminal response replaces that checkpoint.
The composer shows Stop while a run is active and reports queued, reconnecting,
and cancelling states, along with the deadline when available.
If contact is lost, the chat stays busy. Reconnect checks the same response,
Stop can retry cancellation, and confirmed Stop tracking releases the chat
without cancelling the remote run. Chat deletion asks
for confirmation and has no undo; a late completion must never recreate a
deleted session.

New-chat titles are generated by a separate non-streaming GPT-6 Luna request
with reasoning effort set to `none`.
The title can vary with the message's specificity but is capped at 60 characters.
The title request is stored remotely and is independent of the conversation's
streamed response. The first send and edits to the first prompt save a short
local title from the prompt text or attachment name. A generated title is
queued for immediate save when it arrives, even after the answer has finished.
The local title remains if the request fails or returns no title text. Editing
the first prompt cancels any older title operation for that session, and late
results cannot overwrite the replacement title. Editing a later prompt,
retrying, or regenerating does not change the title.

### Instructions, Tools, Attachments, And Output

The application prepends the active model identity and configured knowledge
cutoff to any selected reusable custom instruction. The combined text is sent
in the top-level Responses API `instructions` field. Model identities,
capabilities, cutoff metadata, defaults, and configuration normalization are
owned by `constants.ts`.

For standalone chats, the reusable System instructions picker remains at the
top of the Chat settings panel on desktop and mobile. That panel is hidden
until toggled from the chat header or the composer's model summary; it opens
as a side panel at or above 768 px and as a bottom sheet below. The picker's
adjacent accessible disclosure starts collapsed, keeps local unpersisted state, and
reveals the inline name/content editor plus explicit create and immediate-delete
actions. Instruction management does not open a separate page or modal. Project
chats hide this picker because their project instructions are resolved live.

Model catalog changes must verify identity and knowledge-cutoff metadata against
the official model reference and normalize persisted chat configurations so
existing chats in supported workspace formats remain loadable. GPT-6 Astra
supports Low, Medium, High, Xhigh, and Max reasoning, with Max as its fallback
for unsupported saved efforts.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
and [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)
appear first in the picker. Each has a 1,050,000-token context window and
supports Low, Medium, High, Xhigh, and Max reasoning, text verbosity, and
prompt caching controls and diagnostics. GPT-6.3 Astra with Max reasoning is
the application default when a new chat has no prior configuration to inherit.
It uses the May 18, 2026 cutoff. GPT-6.2 Sol uses the June 1, 2026 cutoff and
defaults to Medium reasoning. Each model's default effort is also its fallback
for unsupported saved efforts. Chats saved with GPT-6.2 Astra use GPT-6.3 Astra
when loaded, retaining supported reasoning efforts and other chat preferences.

Only GPT-6.3 Astra offers **Persistent** after Max in Reasoning effort.
The selection is transient and applies to the next launched send, edited
resend, retry, or regeneration. Switching chats or models clears it. An
assistant message records `persistent` in its effort snapshot. Saved chat
preferences, new chat inheritance, and configuration normalization use fixed
efforts. The README describes the 24-hour window and possible token costs.

GPT-6.1 Sol replaces GPT-6 Sol in the picker and API requests, uses the April 30,
2026 knowledge cutoff and 1,050,000-token context window, and supports Low,
Medium, High, Xhigh, and Max reasoning with Medium as its default and fallback.
The [official model reference](https://developers.openai.com/api/docs/models/gpt-6.1-sol)
does not support None or Minimal reasoning.
Saved chats configured for GPT-5.6 Sol or GPT-6 Sol select GPT-6.1 Sol when
loaded; unsupported saved efforts normalize to Medium. Saved GPT-5.6 Luna
configurations select GPT-6 Luna.
GPT-6.1 Terra replaces GPT-5.6 Terra in the picker and API requests, uses the
June 1, 2026 knowledge cutoff and 1,050,000-token context window, and supports
None, Low, Medium, High, Xhigh, and Max reasoning with Medium as its default
and fallback, per the
[official Terra model reference](https://developers.openai.com/api/docs/models/gpt-6.1-terra).
Saved GPT-5.6 Terra configurations select GPT-6.1 Terra, preserving supported
reasoning efforts and other chat preferences. After the
[API deprecations](https://developers.openai.com/api/docs/deprecations#upcoming-deprecations),
saved GPT-5 Nano configurations select GPT-6 Luna and saved o3 configurations
select GPT-6.2 Sol. Both preserve supported reasoning efforts and other chat
preferences. GPT-5 Nano's saved Minimal effort falls back to Medium.
Historical answer labels remain as recorded.
These configuration upgrades retain the supported local v5 and portable archive
v3 formats without a schema-version change.

Chat settings includes a Prompt caching switch, enabled by default. On GPT-5.6
and GPT-6 models, turning it off disables prompt cache reads and writes for
future turns.
Older models show a disabled, on switch with an automatic-caching explanation;
the saved preference is retained when switching back to a supported model.
The preference follows the existing last-used configuration inheritance for
new standalone and project chats.

Web Search and Code Interpreter can be enabled per chat. The Web Search card is
an accessible disclosure that starts collapsed; its local disclosure state is
not persisted and is independent from the persisted enable switch. Expanded
options remain editable while the tool is disabled. Search context supports
Low, Medium, and High. Approximate location supports bounded City and Region
text plus a two-letter Country code, with an explicit clear action. New chats
and saved configurations without these options default to Medium and New York,
NY, US. A cleared location is persisted as `null`. Code Interpreter requests an
automatic container.

Supported attachments are validated and normalized by
`utils/attachmentValidation.ts`, including the 50 MiB per-attachment/combined
limit and the 100-attachment per-message limit.
The file extension selects the format. Image, PDF, and office formats reject a
reported MIME type that does not match; text and code extensions accept any
`text/*` type and fall back to `text/plain` for other reported types because
platform MIME tables disagree for them. Draft attachments are appended through
the drafts reducer so overlapping asynchronous attach flows cannot drop each
other's files. Enter sends only when no IME composition is active.
Images become `input_image` content parts. Other readable attachments become
base64/data-URL `input_file` parts. Clipboard file paste follows the same
validation path.

Responses can render GitHub Flavored Markdown, inline and display TeX math,
citations, refusal or incomplete output, reasoning summaries, usage details
including cache-read and cache-write token counts when reported, and generated
Code Interpreter files. Each Code Interpreter call is stored as a
`code_interpreter` output message holding a `python` fence followed by one
`output` fence per log entry, without headings. The UI groups these runs in a
collapsed "Ran code" section above the answer, and the renderer attaches each
output fence to the preceding block as a height-capped panel.
Every fenced block has a copy button that copies its text without the
closing fence newline. Fences labeled with a language from lowlight's common
grammar set are syntax highlighted. Unlabeled fences are not auto-detected,
and `output` or unknown languages render plain.
Math accepts dollar delimiters as well as `\(...\)`
and `\[...\]`; delimiter normalization must not alter Markdown code spans or
fenced code blocks. A single dollar sign immediately followed by a digit is
treated as currency text rather than a math delimiter; `$$` display delimiters
are exempt. Use `\(...\)` for numeric-leading inline math. Only validated absolute `http(s)` links open in a new tab with
`noopener noreferrer`; only in-page `#` fragment links navigate within the
document; protocol-relative, relative, and unsupported-scheme URLs render as
plain text. Markdown images allow inline raster `data:image/*` (PNG, JPEG, GIF,
WebP, AVIF) and `blob:` sources; remote `http(s)` Markdown images never render
auto-fetching `<img>` tags and instead render as safe external links (or plain
label text when already inside a Markdown link), while non-`http(s)` or SVG
image URLs render only alt text. Web citation chips use a local globe icon
rather than fetching third-party favicons.
Generated files are cached into the shared local blob store when possible.
Cached files remain downloadable without an API key. An uncached download
requires either the Settings key or the compiled local environment key plus
both remote container and file IDs. Cache failure must preserve the remote
metadata and must not fail the completed response.

The chat Export control downloads a Markdown transcript; it does not publish a
link. The transcript contains message text and uses a placeholder for an
attachment-only turn. It omits attachment bytes, response details, sources,
and generated-file references.

### Projects And Reusable Sources

A project owns a required name, fixed-enum icon, inline project
instructions, member chats, and at most 40 locally canonical sources. The sidebar provides project hierarchy, expandable
member chats, separate Projects and Chats sections, and global project/chat
search with the project path shown for chat matches. Project rows show their
icon and name without an aggregate chat counter, plus a shortcut that creates a
new chat with that project's membership. The standalone Chats section has the
same shortcut for creating a chat outside every project. These
shortcuts appear on row or section hover and keyboard focus on desktop, and
remain visible on mobile where hover is unavailable. The Projects heading has
the same hover-revealed shortcut for creating a project, and the welcome screen
shown without a selected chat offers new-chat and new-project actions.
Selecting a project opens its project home; below 768 px that home occupies
the full main sheet. The chat composer remains mounted behind the project home
so its per-session text, attachments, and validation state survive visiting a
project from either a standalone or project chat.

The selected icon appears on the project home, in its sidebar row, and in each
member chat header. Project chat headers use `Icon Project / Chat`; standalone
chat headers continue to show only the chat title. The icon enum includes a
health option.

Every new chat, standalone or project member, copies the last used chat
configuration: the current chat's configuration, else the most recently
modified chat's, else the application default. This is one global preference
shared across projects, so settings chosen in one project's chat carry into
the next chat created anywhere. The copy includes `systemInstructionId`;
project instructions still take precedence at request time. Projects carry no
per-project chat defaults; a legacy `defaultConfig` key in a stored project is
accepted and dropped on read. Project instructions are resolved live
when each request starts and override the chat's reusable global instruction.
Existing project chats therefore see instruction edits on their next request,
while an in-flight request retains its snapshot. Project sources configure
future context but do not add another chat's transcript or provide cross-chat
memory.

Project membership is assigned when a project chat is created or when a
portable archive is imported. The application exposes no chat-moving workflow.

Project source selection permits at most 10 files at once and preserves the
strict per-file limit of less than 50 MiB. Each file is stored and verified in
the local blob store before any remote operation. The official File Search
extension set routes supported documents/code to `file_search`; spreadsheet and
delimited analysis formats route to Code Interpreter; other supported images or
files are `direct_attachment` and must be selected explicitly in the composer.

One lazily created vector store belongs exclusively to each project. OpenAI File
objects are never shared across projects, even when local content-addressed bytes
deduplicate. One project-operation owner serializes local source acquisition,
reconciliation, upload/index, deletion, remote cleanup, and API-key switching.
Ownership begins when work is enqueued, before an asynchronous local blob read,
and UI busy state is derived from unique operation tokens rather than source IDs.
Opening a project reconciles interrupted remote state once per project/key pair;
a failed reconciliation or retryable initial-indexing failure remains retryable
on reopen, while terminal, unsupported-format, quota, and authentication
failures remain failed until retried manually. The index-level status describes only
the project vector store: a rejected or failed source never makes the project's
other ready sources unavailable. The UI exposes uploading, indexing,
ready, failed, removing, and needs-indexing states, error/retry, canonical local
download, capability, type, size, and workspace indexed usage.

If any configured automatic source is pending, failed, disconnected, or bound
to another key, request construction blocks. A confirmation may override that
check for one request only; the current project instructions still apply and no
automatic source IDs are sent. Direct-attachment sources do not cause this
block.

Deleting a source immediately removes it from future context, atomically writes
a durable cleanup tombstone, and deletes the underlying OpenAI File. A `404`
delete is success. The project vector store remains. Retried indexing first
deletes any previous failed File so retries cannot orphan duplicates.
Every File Search request filters the vector store by the retained, ready
project source IDs using their `openai_studio_source_id` attributes. Pending
remote deletion therefore cannot reintroduce a removed source into new search
results. A vector-store request without a nonempty source allowlist is rejected
before the API call. This request-only context does not change persisted formats.

Project deletion confirms chat/source counts and external-backup persistence,
blocks active responses or source work, removes the project and member chats
atomically, publishes the same deletion through both manifest slots, and clears
the merge/restore undo point once the deletion commits so a failed initial
commit never discards an existing undo point. Chats never return to standalone
history. Remote cleanup deletes every project File before the vector store.
Cleanup failures remain nonportable, visible, and retryable in Settings.

API-key editing is staged. When app-managed resources use the old key, saving a
different key first converts them to cleanup work, completes deletion with the
old key, and only then persists the new key. Authentication or cleanup failure
blocks the switch and exposes the resource IDs for dashboard cleanup. Plaintext
old keys are never retained separately. If the old key cannot authenticate,
the user may continue only by explicitly confirming that every listed resource
was deleted manually in the dashboard; that confirmation clears the matching
local cleanup records before the new key is persisted.

The app enforces a 900 MiB ceiling across app-managed vector-store
`usage_bytes`, not raw source sizes. Before each searchable ingestion it refreshes
usage for accessible app-managed stores, polls indexing to a terminal state,
then refreshes actual usage across the matching key's managed stores before
accepting the completed source. Reconciliation applies this same aggregate
check before promoting an interrupted searchable source to ready, including
stores belonging to projects that are not currently open. An unavailable usage
check keeps the recovered source failed with its File ID available for retry.
Crossing the ceiling durably marks the source failed with its File ID before
deleting that File. Successful rollback clears the ID; a failed deletion keeps
it recorded and unavailable for search so retry can finish cleanup. The same
quota rejection path serves live ingestion and recovery. This application
headroom does not guarantee that
the OpenAI account remains inside its free allowance because unrelated vector
stores also count and parsed chunks/embeddings can exceed source bytes.

Pricing is externally controlled. The user guidance links the live
[OpenAI pricing page](https://developers.openai.com/api/docs/pricing#built-in-tools)
and, as of this specification update, describes the listed 1 GiB account-wide
free vector storage, $0.10/GiB/day beyond it, $2.50 per 1,000 Responses API File
Search calls, and normal model billing for retrieved tokens. These values are
documentation, not application constants.

### Workspace Backup, Merge, Restore, And Undo

Manual Backup produces a portable, unencrypted ZIP containing conversations,
projects, project sources, custom instructions, referenced attachments, and
locally cached generated files. It excludes the API key, remote project
registry, and device-local automatic-backup preferences.

Restore validates the complete archive and shows a preview before replacing the
workspace. It preserves the current device's API key. Merge begins after file
selection without a separate preview or confirmation; it preserves all current
settings and chats and imports only whole accepted archived chats and their
referenced instructions and blobs.

Before either mutation publishes, the application creates, stores, reads back,
and validates an action-specific recovery archive. The latest successful
restore or merge exposes `Undo last restore` or `Undo last merge`. Undo is
single-use, is not advertised across an application restart, and applies only
to the latest successful workspace mutation.

Compatible Chromium browsers and Electron can opt into automatic folder
backups. Other browsers retain portable Backup, Merge, and Restore through
sharing, download, and file selection.

## Architecture And Responsibilities

The application has no router, React context, external state store, or
application server. `index.tsx` mounts the application, and `App.tsx` owns
workspace loading, sessions, settings, persistence coordination, backup state,
and active request state. State flows into functional components through props.

```text
ChatArea user input -> App request/session state -> openaiService streaming API
                              |
                              +-> storage persistence
```

Primary boundaries are:

- `components/ChatArea.tsx`: composer, per-session drafts, attachments, message
  rendering, latest-message editing, response details, citations, generated
  files, copying, conversation export, and the welcome screen shown without a
  chat.
- `components/Sidebar.tsx`: chat search and selection, project hierarchy and
  global search, chat/project creation shortcuts, and the Settings entry.
- `components/SettingsDialog.tsx`: theme, API key, pending remote cleanup,
  workspace backup/merge/restore controls, automatic backups, and application
  version, rendered as a dialog owned by the sidebar.
- `components/ProjectHome.tsx`: project metadata, icon, instructions, source
  lifecycle and usage, new project chats, and permanent deletion.
- `components/ConfigPanel.tsx`: custom instructions, model, reasoning,
  verbosity, and tool configuration, rendered as the chat settings panel.
- `components/ui.tsx`: shared presentational primitives (buttons, switches,
  segmented radio groups, dialogs, callouts, view headers) built on the
  semantic design tokens.
- `components/TitleBar.tsx`: Electron-only window controls.
- `services/openaiService.ts`: Responses API request construction, streaming,
  cancellation, title generation, citation processing, and generated-file
  retrieval.
- `services/responseStreamState.ts`: per-request partial text, phased output,
  and reasoning accumulation plus atomic message checkpoints.
- `services/projectOperationOwner.ts`: tokenized project-source busy state,
  serialized work, reconciliation deduplication, and workspace-epoch invalidation.
- `services/projectSourceService.ts`: OpenAI File and vector-store lifecycle,
  usage refresh, interruption reconciliation, key fingerprints, error classes,
  and durable cleanup execution. `utils/projectSources.ts` owns routing and
  project-source limits.
- `services/storage.ts`: typed whole-workspace read/partial-write facade over
  the OPFS data directory, runtime schema validation, immutable generations,
  blobs, and workspace replacement. Persisted filenames remain internal to the
  generation store rather than acting as public API selectors.
- `services/workspaceSchema.ts`: strict runtime boundary for persisted sessions,
  settings, instructions, IDs, limits, and cross-references.
- `services/workspaceBlobs.ts`: pure enumeration of attachment, generated-file,
  and project-source blob references for generations, archives, and merge plans.
  Each consumer retains its own integrity checks and deduplication policy;
  merge enumerates only accepted imported chats and projects.
- `services/workspaceGenerationStore.ts`: immutable object/blob publication,
  complete-generation validation, pinning, and garbage collection; manifest
  types and paths live in `services/workspaceGeneration.ts`.
- `services/workspaceArchive.ts`, `services/workspaceMerge.ts`, and
  `services/workspaceRestore.ts`: portable ZIP integrity, collision-safe merge,
  replacement, recovery, and undo.
- `services/backupDestination.ts` and `services/backupScheduler.ts`: destination
  capabilities, permission state, scheduling, read-back validation, retry, and
  retention.
- `services/workspaceSync.ts`, `services/saveQueue.ts`,
  `services/operationRegistry.ts`, and `services/serializedOperationQueue.ts`:
  cross-tab ownership, versioned saves, in-flight ownership, invalidation, and
  serialization of destructive work.
- `electron/main.js`, `electron/preload.cjs`, `electron/csp.js`, and
  `electron/backupFiles.js`: Electron lifecycle, sandboxed renderer isolation,
  narrow renderer IPC, CSP and navigation policy, folder selection, and atomic
  managed-file operations.

Keep locally testable rules in these modules rather than adding them to
`App.tsx`. Responses API request, input, tool, usage, and stream-event types in
`types.ts` remain aliases of the installed OpenAI SDK exports rather than a
parallel hand-written API schema.

## Coordination And Save Invariants

Storage must load successfully before any write is enabled. Initialization
defaults must never overwrite a workspace that could not be read. A storage
failure leaves the application in an explicit load-error state.

`WorkspaceCoordinator` grants one tab writer ownership. Reader tabs reload
published revisions and do not write. Writer acquisition reloads before writes
resume. A stale writer is rejected by revision checks rather than overwriting a
newer generation. A reader accepts only a coherent generation bracketed by the
same persisted revision; after three continuously changing reads it reports a
load failure instead of applying state from a revision it did not confirm.

Within one renderer, the storage facade exposes one typed generation read and
one typed partial-workspace write. It serializes partial saves, atomic
multi-object publications, and whole-workspace replacements through one
nonblocking write queue. Project metadata edits therefore cannot race source
upload/index status persistence on the same workspace revision. A browser
revision conflict still relinquishes writer ownership; the single-instance
Electron renderer remains writer, resynchronizes the confirmed persisted
revision on the serialized storage queue, and allows the save queue to retry
instead of entering an unrecoverable reader state.

Session changes use a one-second trailing save and a five-second maximum wait
during streaming. Request boundaries save immediately. Settings, custom
instructions, and project metadata/defaults use a 500 ms trailing save. The
versioned queue serializes writes,
retries failures after 500 ms, 1.5 seconds, and 5 seconds, and can be flushed
explicitly.

Pending data is flushed when the page becomes hidden, on `pagehide`, and on
`beforeunload`. The coordinator retains writer ownership through these
checkpoints instead of demoting the tab before App can flush. Ownership is an
exclusive Web Lock, which is required outside Electron; explicit disposal or
document destruction releases it. Browser termination cannot guarantee
completion of asynchronous writes, so visibility checkpoints and ongoing
autosaves remain necessary.
Electron's close handshake blocks new mutations and pauses admission to the
project-operation owner. It checkpoints and detaches runs with a response ID,
leaving them recoverable on restart or Keep working. It marks active requests
without an ID stopped. Writer handoff also detaches local connections. It waits for
every already-owned task to settle, including uploads, indexing, cleanup, and
their remote-ID persistence, before entering the destructive-operation queue.
Pending React state and save effects are committed before the final save flush
and due backup. Only then may the renderer confirm close. Restore and undo stop
and checkpoint active responses during invalidation, so a
cancelled or failed mutation leaves final stopped turns rather than streaming
ones. Keep working cancels
the close attempt and resumes project work; a cancelled attempt cannot confirm
close when delayed work finishes. The main process keeps the window closable
when the renderer cannot answer: a crashed or unresponsive renderer completes
a pending close immediately, a renderer reload discards the pending request so
the next attempt sends a fresh one, and a close requested before the renderer
registered its listener is re-sent when the listener reports ready. There is
no close timeout; a live renderer owns draining, so a long close-time backup
is never cut short. A project-task failure or remote-state save
failure during draining remains a close error until cancellation, even when a
batch operation handles the error internally. Retry can retry saves/backups;
failed project work must be resolved after choosing Keep working.

The operation registry owns response, title, archive-export, archive-read, caching, and
workspace-mutation lifetimes. Session deletion and workspace replacement
invalidate affected operations so late work cannot restore removed state.
Cancelling a manual export during File System Access writable acquisition or
write aborts the writable stream instead of closing and committing it.
Destructive and workspace-wide changes pass through a serialized operation
queue. The separate project-operation owner serializes every project-source
mutation and rejects persistence from an invalidated workspace epoch. Restore
and undo acquire the workspace-mutation barrier before their first asynchronous
flush, so new project work cannot enter between a busy check and replacement.
App's restore and merge handlers share `runWorkspaceArchiveMutation`, which
owns queue admission, the save flush, operation invalidation, archive progress
and cancellation, revision publication, guarded reload, and cleanup. Restore
keeps its preview/confirmation and may invalidate active responses; merge starts
immediately from file selection and requires idle responses. Both exclude
project work. Merge retains its post-action backup evaluation. Undo and Electron
close retain their separate workflows on the existing operation queue.

Source-library additions/removals, permanent project deletion, and remote
cleanup-journal transitions save immediately. A project deletion uses an
atomic multi-object write and two verified publications. Source ingestion is
serialized with reconciliation, source/project deletion, remote cleanup, and
API-key switching. Restore, merge, and undo cannot race owned project work.

## Responses API Contract

`services/openaiService.ts` constructs the OpenAI client in the renderer with
`dangerouslyAllowBrowser: true`. A key supplied in Settings takes precedence
over `process.env.OPENAI_API_KEY`. The same resolver supplies project-source
upload, indexing, reconciliation, request-context availability, deletion, and
retry cleanup, while the Settings field continues to display and persist only
the user-entered value. The project uses OpenAI JavaScript SDK v7.76.0 or compatible, whose
development and build tooling requires Node.js 22 or newer; Responses API
request, response, usage, and stream-event types remain direct SDK aliases.

Streamed generation sets SDK `maxRetries: 0` to avoid ambiguous duplicate
requests. Title generation and generated-file retrieval retain SDK default
retry behavior. Optional reasoning-summary capability is retried only when the
API explicitly rejects that option; unrelated or ambiguous failures are not
retried.

[Persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning)
uses `reasoning.experimental.persistent.deadline: "24h"` and the hosted
`clock` tool with `reasoning.effort` omitted. Both capability and history
fallbacks retain this choice. The latest valid `reasoning_deadline` output
item supplies the absolute cutoff shown in local time. A terminal incomplete
response with `reasoning_deadline_exceeded` retains available output and
displays the deadline-expired notice. Studio never renews a deadline itself.

Conversation requests intentionally use `store: true` and `background: true`.
Background execution keeps the response running server-side after the client
connection drops, so a suspended mobile page can resume it; OpenAI documents a
higher time to first token for background responses. Zero Data Retention
projects force `store: false` on background requests, which disables
`previous_response_id` continuation there. When the immediately
preceding assistant turn has an OpenAI response ID, the next request sends
`previous_response_id` plus only the newest user turn. Otherwise it sends the
eligible local transcript. If the API definitively reports that the previous
response is inaccessible, generation may retry once without that ID using full
local history. This recovery is never repeated for the same request and is not
used for ambiguous validation errors. During full-history replay, the newest
user turn's binary attachments remain strictly validated against the 50 MiB and
100-attachment limits; persisted metadata-only attachments (without inline
content or a local blob reference) and oldest historical turns' binary
attachments that would exceed the 50 MiB combined request budget degrade to
`[Attached Files: ...]` filename placeholders so long chats stay sendable.

On GPT-5.6 and GPT-6, `promptCaching: false` sends
`prompt_cache_options.mode: "explicit"` with no explicit breakpoints, disabling
cache reads and writes as documented in the
[OpenAI prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching).
Enabled caching keeps the API's implicit default. Earlier models omit caching
options because they do not support disabling automatic caching. Response
storage and history chaining are independent of this setting. Both the
reasoning-summary and manual-history retry paths preserve the caching mode.
No prewarm requests or longer-lived cache writes are added. For GPT-5.6 and
later, an eligible prefix needs at least 1,024 visible input tokens and the
default lifetime is 30 minutes. A response ID preserves conversation history;
it does not guarantee a cache hit. Repeated turns keep instructions, tool
definitions, reasoning effort, and verbosity stable unless the user changes
settings or project context. Changing those settings, rewriting prior input,
or replaying only the local visible transcript after a response expires can
reduce reuse. A cache key is optional on these models, not required to enable
caching or optimize routing.

GPT-5.6 and GPT-6 conversation requests with caching enabled and a preceding
completed response ID also send `prompt_cache_options.comparison_response_id`. First turns, incomplete
baselines, and older models omit it; legacy assistant records without a status
remain eligible. Manual-history recovery drops the comparison along with the
inaccessible response ID while retaining any explicit caching mode. Diagnostics
do not change caching mode, retention, or retry policy. Terminal response
diagnostics are retained on the assistant message, including after stream resumption. Response details show
only a compact cache-miss reason; hits, unavailable/expired comparisons, and raw
diagnostic token estimates add no UI. Unknown/malformed API diagnostics are
omitted and extra API fields are stripped so optional metadata cannot block
answer persistence. Usage counters remain authoritative.
Terminal usage passes through `utils/responseUsage.ts` on both initial and
resumed streams. Only supported fields are copied, including the optional
cache-write lifetime breakdown. Unknown API fields are stripped at every usage
level. Invalid required usage omits usage rather than losing the answer;
invalid optional counters/breakdowns are omitted without inventing zeros.
API-derived `incompleteReason`, `outputMessages` phases/bounds, `sources`,
`generatedFiles`, `responseId`, `fileSearchCallCount`, and `thinkingDuration`
are similarly normalized at the `services/openaiService.ts` boundary, and
`services/responseStreamState.ts` enforces the same 1,000-entry `outputMessages`
limit on streaming checkpoints and interrupted or stopped turns (preserving full
accumulated `content`), so additive or unbounded API metadata cannot fail strict
session persistence. Persisted records and archive imports retain strict runtime
validation.

Every project request receives an explicit immutable `ResolvedProjectContext`
captured by `App.tsx` before the user turn is added. The request always sends
the snapshot's project instructions, including with `previous_response_id`,
because prior-response instructions are not inherited. Project instructions
take precedence over reusable global instructions.

A ready searchable project adds exactly one `file_search` tool with the
project's vector-store ID, `max_num_results: 20`, and normal
`tool_choice: "auto"`. Ready analysis File IDs are added only to an enabled Code
Interpreter automatic container. Ordinary direct/base64 attachments remain
unchanged. File Search errors never trigger a retry with the project tool
removed; the only request fallback remains the existing definitive
`previous_response_id` replay, which preserves project context.

Ordinary requests do not include `file_search_call.results`. File citation
annotations become non-URL `{kind: "file", filename, fileId,
projectSourceId?}` sources, while historical and current web citations use
`{kind: "web", title, url}`. Actual `file_search_call` output items are counted
on the persisted assistant message for diagnostics.

Assistant output messages retain their API order and optional `phase` value.
Output rendered from a Code Interpreter call is unphased and carries
`kind: "code_interpreter"`. Manual-history requests, including
inaccessible-`previous_response_id` recovery, replay each retained assistant
output separately with `commentary` or `final_answer` unchanged; `kind` is local
metadata and is never sent, so Code Interpreter runs replay as unphased
assistant text. Unphased output remains valid for older responses, and older
Code Interpreter output without `kind` renders inline with the answer. The UI
presents commentary in a collapsible Progress section, Code Interpreter runs in
a collapsed "Ran code" section, and the remaining final-answer and unphased
output as the primary result, which is also what response copying uses.
Markdown conversation exports label phased and Code Interpreter output, and
portable archives preserve the same records. This is intrinsic response metadata, not a
user configuration option.

Changing response storage policy requires a corresponding redesign of
continuation behavior and an update to the public privacy guidance in
`README.md`.

The streamed lifecycle is:

1. Create the assistant placeholder, record request ownership in workspace
   state, and mark the session for immediate persistence.
2. Accumulate reasoning-summary and `response.output_text.delta` events while
   routing visible deltas to the originating session, and record the response
   ID and the latest event `sequence_number`.
3. When the connection drops (a `TypeError` or SDK connection error) or the
   stream closes early after the response ID is known, wait with exponential
   backoff from one second until the page is visible and online, then resume
   with `responses.retrieve(id, { stream: true, starting_after })` and keep
   accumulating. The resume request must not repeat `include`: the API
   rejects it for background responses and reuses the creating request's
   value. Each connection has its own abort controller that follows
   the request signal. When the page becomes visible or the browser comes
   online while no event has arrived for five seconds, the current connection
   is dropped deliberately and resumed the same way after the base delay,
   because a suspended mobile page can lose its connection without an error.
   An open connection that delivers no event for two minutes is likewise
   dropped deliberately so a silently dead connection resumes without waiting
   for a page event. Aborting the resume
   request before its headers arrive rejects with the SDK's
   `APIUserAbortError`; after a deliberate drop that rejection resumes like a
   connection loss, while after a stop it is treated as the abort and cancels
   the background response.
   Consecutive reconnects without any received event are limited to five; a
   received event resets that count and deliberate drops do not consume it.
   Failures before the response ID is known, HTTP API errors, and stream
   `error` or `response.failed` events are never retried.
4. Treat `response.completed` or `response.incomplete` as the authoritative
   terminal response, including content, citations, generated files, refusal,
   usage, model metadata, and incomplete reason.
5. Reject a stream that ends without a terminal response once the resumption
   budget is spent.

`thinkingDuration` is the time to the first streamed primary text token. A
`commentary`-phase Progress update does not stop this timer; `final_answer` and
legacy unphased output do. This is not total request time or chain-of-thought
duration. Stopping aborts the request signal and retains partial content.
After restart the writer polls `responses.retrieve` for the same ID while
visible and online, backing off from two to thirty seconds. It never repeats
creation or replays deltas. The terminal parser is shared with streaming.
Recovered timing uses zero when time to first token is unavailable.
Explicit Stop with a known ID detaches the stream or poll and calls
`responses.cancel`. A confirmed cancellation retains partial text as stopped.
If completion wins the race, the terminal answer is kept. An unconfirmed
cancellation or retrieval failure keeps the pending marker for another
attempt. A terminal API failure ends tracking and makes the turn retryable.
Before the first response ID arrives, Stop can only abort locally. Deleting
a chat or replacing the workspace aborts active operations and requests
best-effort cancellation.

Citation post-processing is pure. It recognizes supported markers and
annotations, assigns stable source numbers, and deduplicates sources. It parses
Markdown to locate complete source links and protected literal content, then
edits source spans without reserializing the document. Matching links take
precedence over annotation offsets, including angle-bracket destinations and
URLs with parentheses. A replaceable citation token must be a single marker;
an annotation spanning several markers must never delete intervening prose.
Prose annotations may only append a citation at a sentence or paragraph end
outside headings, formatting, links, tables, and literal content. Unverifiable
placements retain source metadata without changing the text. Redundant adjacent
source labels are removed outside code and other literal content. Link extraction
when Web Search is disabled uses the same structural parsing, preserving code
examples and images. These rules apply to every model and to terminal complete
and incomplete responses; streamed deltas remain unmodified.

Enabled Web Search requests use the normalized per-chat options for
`search_context_size` and `user_location`. API-facing option types derive from
the installed SDK. Location values are trimmed, blank fields are omitted, and
country codes are uppercased before request construction. When all location
fields are blank or the user clears the location, the request omits
`user_location` entirely. Source inclusion remains
`web_search_call.action.sources`.

## Persisted Data And Runtime Validation

The persisted workspace owns `Session[]`, `AppSettings`,
`SystemInstruction[]`, `Project[]`, and `ProjectRemoteState`. Sessions own
messages, chat configuration, timestamps, and optional `pendingRequest`
records. The local pending marker can include a bounded, path-safe
`responseId` only for the latest user and streaming assistant pair with
matching request references. Its optional `deadline` is a UTC timestamp in
milliseconds and requires that ID. Local v5 accepts older markers. Archive v3
creation and inspection strip both fields so restoring or merging a ZIP never
claims a live run. The additional `reasoning_deadline_exceeded` incomplete
reason round-trips through both formats. Versions stay unchanged. Older
clients may reject records containing the new fields or reason.

Persisted assistant messages carry the
static model name used for historical labels and may carry an ordered
`outputMessages` list containing content plus an optional `commentary` or
`final_answer` phase and an optional `kind` whose only value is
`code_interpreter`. Older application versions may reject output messages
containing `kind`. Aggregate `content` remains required even when
`outputMessages` is present. `outputMessages` is optional within the supported
formats; messages without it retain the aggregate representation used by
partial/error handling. Optional `promptCacheDiagnostics` retains the SDK
comparison result; cache misses include a known reason, a nonnegative integer
`cache_missed_tokens`, and optional `comparison_reusable_tokens`. Other outcomes
contain only their discriminator. These assistant-only records round-trip through
local v5 and portable archive v3 without a version change or migration. Existing
records may omit the field; older application versions may reject newly written
records containing it. Normalization preserves the optional field unchanged.
Usage may also carry `input_tokens_details.cache_write_tokens_details` with
bounded nonnegative integer `ttl_30m_tokens` and `ttl_12h_tokens` counters. Both
are required when the optional breakdown is present; zero values are valid.
The breakdown round-trips through local v5 and archive v3 without a format
version change. Older records may omit it and `cache_write_tokens`; older app
versions may reject records containing the new breakdown. Responses API type
aliases continue to use the installed SDK exports.
Refusal text is part of `content`; the retired
`refusal` message field and `generatedFiles[].source` are no longer written
but remain accepted on older records.

`Session.projectId` is an optional reference into `Project[]`. Project records
own inline instructions, globally unique project/source IDs, fixed
icon/capability enums, timestamps, and local source blob references (with no
per-project chat defaults; legacy `defaultConfig` keys are accepted and dropped
on read). A project contains at most 40 sources.

Local schema v5 is the only supported persisted format and uses the strict
color-free project shape. Earlier generation versions are rejected without
republishing or changing their records. Portable archives use a separate v3
format. Optional-field defaults apply within these supported formats and do not
migrate earlier local or archive versions. Within v5 and archive v3, the
retired project `defaultConfig` key is the one tolerated legacy key: it is
ignored on read, never written, and excluded from project merge identity.

`ProjectRemoteState` is a separate nonportable registry of project vector-store
IDs, project-exclusive OpenAI File IDs, transient status/error/usage, optional
failed-file `lastErrorKind` classification (`authentication`, `quota`,
`unsupported_format`, `retryable`, or `terminal`; omitted on older or non-failed
records and valid only when `status` is `failed`), SHA-256 API
key fingerprints, and cleanup tombstones. Fingerprints detect key/account
mismatch and never replace or preserve the plaintext key. Live indexes must
reference existing projects and sources; tombstones may intentionally reference
already deleted local objects.

Attachments, project sources, and cached generated files use
`LocalBlobReference` records with a lowercase SHA-256 digest, byte size, and
optional MIME type. Persisted attachment records contain only their name, MIME
type, optional size, and optional local-blob reference; metadata-only
attachments remain valid. Transient API-input data URLs and runtime object URLs
are never persisted and are rejected if found in stored sessions or archives.

`services/workspaceSchema.ts` rejects unknown keys, unsupported enum values,
invalid or duplicate IDs (including `Object.prototype` member names such as
`constructor`, which plain-object registries could not key), oversized collections or text, malformed local-blob
metadata, invalid pending-request links, and dangling session, instruction,
project, source, or live remote-registry references. TypeScript types alone are
not a persistence boundary.

A persisted-field change must deliberately update the TypeScript type,
configuration normalization when relevant, every affected runtime parser, and
the compatibility or schema-version policy. It must re-check IDs and
cross-references and update schema, storage integration, and portable archive
contracts as applicable.

Persisted chat configurations may omit the boolean `promptCaching`; normalization
then defaults it to `true`, while explicit `false` remains off. Nonboolean
values are rejected. This additive field round-trips through local v5 and
portable archive v3 without migration or a version change; older app versions
may reject records containing it.

Persisted chat configurations may omit `tools.webSearchOptions`. Missing options
normalize to Medium with the approximate New York, NY, US location. An explicit
`userLocation: null` remains distinct and means no geographic hint. Runtime
validation accepts only Low, Medium, or High, the `approximate` location
discriminator, bounded City and Region strings, and an at-most-two-letter Country
value; unknown nested keys are rejected.

## Local Storage And Recovery

The workspace lives in the Origin Private File System. Startup probes that
OPFS directories and writable file streams are both available; a browser or
Electron renderer without them fails visibly instead of opening a different
store. The retired IndexedDB backend is never opened; a nonempty
`openai-studio-storage` database found beside an empty OPFS workspace stops
loading so the retired records are not hidden behind a new empty generation.

Local storage schema v5 uses alternating `workspace_manifest_a.json` and
`workspace_manifest_b.json` records. Each manifest references immutable
SHA-256 session, settings, instructions, projects, and remote-registry JSON
objects under `objects/`, plus attachment, project-source, or generated-file
bytes under `blobs/`.

A generation is usable only when its manifest, every referenced object and
blob, and all runtime schema and cross-reference checks validate together.
Startup tries the highest revision first and falls back only to a complete
older generation. It never combines records from different revisions. If both
manifests are unusable, loading fails instead of publishing defaults.

A save verifies new objects and blobs before publishing the alternate manifest
slot, reads that slot back and requires its exact serialized bytes to match,
parses and validates the persisted generation, and only then garbage-collects.
A generation whose manifest bytes are unchanged since it was last fully
validated in this tab is trusted without re-hashing its blobs; full content
verification runs at load and on every revision resynchronization, whenever a
manifest's bytes change (including cross-tab updates), and for every blob a
save newly references. Garbage
collection parses both manifests without re-reading their contents.
A missing, truncated, or substituted manifest rejects the save without advancing
the facade revision or collecting objects; the preceding complete generation
remains available for recovery and retry.
Unchanged content-addressed objects are reused. Garbage collection retains
every parseable manifest, staged bytes awaiting publication, and content pinned
by an active `readWorkspaceSnapshot()` until its release callback runs. A blob
is registered as staged before its bytes are written so a concurrent save's
cleanup cannot remove it before its read-back completes.
Once publication is verified, garbage-collection failures are logged without
rejecting the save or withholding its committed revision. A later save retries
cleanup, so a transient maintenance failure cannot strand the writer on a stale
revision.

On a genuinely empty store, the writer publishes an empty schema-v5 generation;
a reader cannot initialize it. Earlier canonical files, `.bak` records,
snapshots, attachment directories, and schema-v3/v4 manifests are unsupported.
They are never converted into an empty workspace or overwritten during load.

Project sources participate in the exact declared blob union and in object
reuse, pinning, fallback, and bounded garbage collection. There is no schema or
backend migration path for earlier versions or for the retired IndexedDB store.

## Portable Archive Contract

The portable format is ZIP archive version 3 with a strict `manifest.json`,
separate workspace JSON entries, and raw `blobs/<sha256>` entries. Every
declared entry includes its canonical path, uncompressed byte length, and
SHA-256 digest.

Creation and inspection enforce:

- a 2 GiB ceiling for compressed and uncompressed archive data;
- at most 100,000 ZIP entries, rejected from the declared central-directory
  count before entries are materialized, and the application attachment-size
  limit;
- canonical non-traversing paths and case-insensitive path uniqueness;
- an exact match between declared and actual entries;
- supported, unencrypted, non-directory ZIP records;
- strict ZIP structure parsing (ZIP CRC values are not checked; the SHA-256
  validation below replaces them);
- exact byte-length and SHA-256 validation for every entry;
- strict runtime schema and workspace cross-reference validation.

Portable settings exclude `apiKey`. Destination handles and paths, folder
permissions, scheduler history, and other device-local state are also excluded.
Archives are unencrypted and may contain sensitive prompts, responses,
instructions, attachments, original project-source bytes, and cached generated
files. A missing cached remote file is reported in archive metadata without
invalidating an otherwise complete archive.

Version 3 contains `workspace/projects.json` and every project source's exact
canonical `blobs/<sha256>` bytes. It excludes OpenAI File/vector-store IDs,
key fingerprints, remote statuses/errors/usage, and cleanup tombstones. Earlier
archive versions are unsupported. Restore publishes projects
with no live remote indexes so automatic sources need indexing under the current
key. Existing device indexes displaced by a portable replacement become local
cleanup tombstones rather than being silently orphaned.

Per-chat Web Search options are part of the session JSON and round-trip exactly,
including an explicit cleared location.

Legacy JSON exports receive a specific unsupported-format error. Unknown archive
versions or non-OpenAI-Studio ZIPs are rejected before a restore or merge source
is exposed.

### Merge Semantics

Merge preserves every current setting, the active chat selection, current
chats, and current custom instructions. Identical archived chats are skipped. A
different chat with the same session ID is retained as a separate copy after
remapping local session, message, request, and pending-request IDs.
Completed and incomplete answers retain OpenAI response IDs and generated-file IDs.

Referenced instructions are reused when their content is identical and are
remapped when IDs conflict. Unreferenced archived instructions are not imported.
Only blobs referenced by accepted imported chats are staged. The final chat list
is newest-first, with current-workspace chats ahead of imported chats when
timestamps tie. The merged result must still satisfy normal workspace limits
and strict reference validation.

Imported projects reuse semantically identical local projects. Project-ID,
source-ID, and case-insensitive name collisions are remapped; the first name
collision gains ` (merged)` and further duplicates gain a numeric merged
suffix. Imported chat memberships and file-citation `projectSourceId` values
follow those maps. An identical skipped chat retains its current local project
membership. Project instructions are independent of reusable-global-instruction
collision logic, and blobs for accepted imported project sources are staged by
the same hash-verified selection rules.

### Restore, Merge, And Undo Atomicity

Restore and merge validate the input, pin the current generation, create and
verify a pre-action recovery archive, stage required blobs, and publish exactly
one replacement generation. Validation, cancellation, recovery persistence,
blob staging, stale-revision detection, or commit failure aborts without
publishing a partial replacement. If a later attempted mutation fails, the
previous valid undo point remains available: it is copied into memory before
the new recovery archive overwrites its path, because a file handle's `File`
becomes unreadable after that overwrite. Recovery archives above 512 MiB keep
the live reference and only best-effort rollback.

Undo validates and restores the recovery archive as a new generation, then
removes the recovery point. Consequently only the latest successful mutation
is undoable once.

Permanent project deletion is deliberately outside this undo contract. It
writes the deletion twice so neither alternating manifest can restore the
project, advances the tracked workspace revision after each verified commit so a
failed second publication reconciles state without desynchronizing later saves,
queues and tracks a save-queue retry of the second publication until a newer
verified manifest overwrites the fallback slot, and clears the current recovery
archive once the deletion commits. External ZIP files are not modified.

## Automatic Backup Contract

Automatic backup is opt-in, writer-tab-only, and changed-revision-only. A
scheduled backup runs after a 30-second startup grace period at the next
eligible foreground opportunity, at most once per local calendar day. The
workspace becomes interactive before destination discovery, managed-file
listing, or scheduled archive work completes. Eligibility is re-evaluated after
startup, resume, writer acquisition, and saves. Responses, generated-file
caching, archive work, and destructive operations postpone it. Electron close
bypasses the grace period and still waits for a due backup.

File System Access destinations persist a directory handle separately from the
workspace. A `prompt` permission state requires an explicit Reconnect action.
When `FileSystemFileHandle.move()` is unavailable, the copy-to-final fallback
aborts failed final writes and removes the unverified target file on write or
read-back failure. Browsers without the directory-picker capability do not use
private application storage as a transfer folder.

Electron keeps absolute destination paths in the main process. Renderer IPC
accepts only validated managed filenames. Writes use a unique managed partial,
sequential backpressured chunks, expected SHA-256 and size verification,
`fsync`, atomic rename, and final read-back. A failed write removes its partial,
or the renamed file when read-back fails, without touching unrelated files.
File-system errors cross IPC as fixed messages carrying only the error code. Destination configuration is restored before
window creation, while the potentially slow selected-folder scan for stale
partials runs after the window is created and excludes active in-progress
partials. Changing destinations is refused while a backup write is active, each
write pins its starting destination, renderer reload/crash or window close
aborts open writes and unlinks their partials, and managed-file reads check file
type and the archive size ceiling before loading bytes into memory.

Archive contents are semantically validated once before publication. The
destination then verifies that its stored size and SHA-256 match those validated
bytes; that proof is reused during rotation instead of rereading the new archive.
Rotation always retains the backup it just wrote plus the two newest other
valid managed backups, so a clock regression cannot delete the newest state.
Only a file whose contents fail archive validation is corrupt; corrupt files
are not counted and are removed only after a replacement verifies. A file that
cannot be read (locked, unhydrated, or vanished) or that uses a newer archive
format is listed as unverified and is never deleted by rotation. Rotation
results directly populate scheduler state instead of triggering another full
refresh. Startup lists managed-file metadata without reading archive contents;
full validation occurs when backup details open, during explicit refreshes, and
when rotation must classify existing files. Unrelated files are never rotated.
Scheduled failures retry after one minute, five minutes, and thirty minutes.

Electron close waits for project work, saves, and a due backup. A failure leaves
the window open and offers Retry, keep-open cancellation, or an explicit close
without backup. The warning covers loss of unsaved changes and remote cleanup
records. Keep working is also available while close is waiting for project work.

## Web, PWA, Mobile, And Electron Constraints

The build toolchain requires Node.js 22.12 or newer. Tailwind CSS is compiled
through its dedicated PostCSS adapter. `index.css` is the CSS-first theme: it
declares fonts, motion, and the semantic color tokens (`surface`, `ink`,
`line`, `accent`, …) whose light and dark values are CSS variables on `:root`
and `.dark`. Components use those semantic utilities rather than raw palette
colors or `dark:` variants, and `App.tsx` toggles the `dark` class on the
document root so dialogs, native controls, and scrollbars follow the theme.

Electron mode uses relative asset paths and disables PWA generation. Every
non-Electron Vite mode currently uses `/openai-studio/`; the generated PWA
`scope` and `start_url` derive from that base. A deployment under another path
must change `vite.config.ts`, which is authoritative for the generated PWA
manifest and service worker.

In development, the unpackaged Electron main process loads
`http://127.0.0.1:5173/` only after `electron/devServer.js` receives the
app-specific health response that the `electron-dev-health` Vite plugin serves
at `/__openai-studio/electron-dev-health` (a fixed header and JSON body). It
retries for up to 15 seconds and then exits with code 1 and a console error, so
a missing, slow, or foreign server on that port is never loaded as the
application document. `vite.config.ts` binds that host and port with
`strictPort`.

The PWA caches the compiled shell and selected assets, including Tailwind CSS.
Google Fonts remain external and are runtime-cached by Workbox. OpenAI requests
remain network-dependent. The manifest and initial HTML provide a light header
color as Android's installed-app fallback, while the separate manifest
`background_color` remains aligned with the dark pre-loader. After workspace
settings load, the app updates the document `theme-color` from the computed
header-surface token alongside the root theme class. The web manifest is kept
out of the revisioned shell precache: requests revalidate it online and retain
the latest successful response in a network-first cache for offline fallback.
`__APP_VERSION__` is read from `package.json` at build time.

The responsive breakpoint is Tailwind's 768 px `md` boundary. A single mounted
sidebar and chat settings panel adapt between desktop and mobile presentation
through responsive classes, so crossing the breakpoint must not discard their
local drafts or disclosure state. On desktop the sidebar is a collapsible
column (hidden from its own header, restored from the view header) and the chat
settings panel is a toggleable right-hand column; below the breakpoint the
sidebar is a drawer and the chat settings panel is a bottom sheet. Each view
header carries the sidebar controls, and the composer's model summary also
opens chat settings. Those controls are mobile-only or desktop-only through
breakpoint variants (`md:hidden`, `max-md:hidden`): the shared buttons set
their own display utility, which outranks a bare `hidden`. The sidebar drawer
avoids CSS transforms so the fixed-position Settings dialog it owns stays
viewport-bound. The project home
adapts within the full main sheet. Layout changes must preserve
hierarchy/search usability, keyboard send behavior, scrolling, overflow, and
light/dark themes at both sizes. The app shell uses the dynamic viewport height. The mobile chat settings sheet has a
definite 85dvh height, with a fixed close header and bottom safe-area padding;
its remaining height bounds the scrollable settings panel so every tool stays
reachable even when instruction or Web Search options are expanded.

Electron is a frameless, single-instance window. `nodeIntegration` is off,
`contextIsolation` is on, and Chromium `sandbox` is on (`sandbox: true`).
`<webview>` attachment is denied. The preload bridge is limited to window
controls, clipboard writes, close coordination, and validated managed-backup
operations. All IPC handlers validate both the main window and its main frame
(`event.senderFrame === mainWindow.webContents.mainFrame`), rejecting or
ignoring calls from other senders or subframes. `electron/bridge.d.ts` owns the
complete renderer bridge contract. The bridge is absent in web mode; Electron
supplies every declared method from its matching preload. Renderer consumers
and typed test doubles use this single declaration, and `electron/preload.test.ts`
checks the exposed shape and backup adapter flow. New-window and external
navigation are denied in the renderer and opened in the system browser under
`electron/urlPolicy.js`.

Production web/PWA and Electron builds inject a strict
`<meta http-equiv="Content-Security-Policy">` tag via `vite.config.ts` and
`electron/csp.js` (`default-src 'self'`, `script-src 'self'`,
`style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`,
`font-src 'self' data: https://fonts.gstatic.com`, `img-src 'self' data: blob:`,
`connect-src 'self' https://api.openai.com`, `worker-src 'self' blob:`,
`object-src 'none'`, `frame-src 'none'`, `base-uri 'self'`,
`form-action 'none'`). Electron also attaches a `Content-Security-Policy`
response header (adding `frame-ancestors 'none'`) to app document/resource URLs
via `session.defaultSession.webRequest.onHeadersReceived`, and Vite development
serves the matching dev header allowing local HMR connections and React Refresh
inline scripts while keeping `img-src 'self' data: blob:`.

The desktop window claims the application identity `com.openaistudio.app`, which
must stay equal to the packaging `appId`, and sets its own window icon so
Windows does not fall back to the generic Electron taskbar entry. Icons come
from `public/icons` when unpackaged and the bundled `dist/icons` copy when
packaged; Windows uses the multi-resolution `icon.ico` and other platforms use
`icon-512.png`. `scripts/generate-icons.js` derives every icon from
`public/icons/favicon.svg`, so the brand mark is changed there and regenerated
rather than edited per file.

When a native file or directory chooser closes, Electron explicitly restores
both the main window and its web contents as the focus target. Renderer file
inputs request this through a sender-validated, focus-only IPC method; the
main-process backup directory chooser performs the same recovery in `finally`.
This prevents Windows native-dialog focus loss from leaving text inputs visibly
clickable but unable to receive keyboard input.

## Security And Privacy Constraints

- This is a direct client for user-owned API keys. Prompts, instructions, and
  attachments are sent to OpenAI, and requests intentionally use server-side
  response storage.
- Searchable and analysis project sources are also uploaded to OpenAI as
  persistent Files; searchable sources are attached to persistent vector
  stores. OpenAI's current data-retention policy, linked from `README.md`,
  governs service-side retention and post-deletion handling.
- The Settings key is stored locally without application-level encryption. It
  is excluded from portable archives, and restore preserves the current local
  key.
- Development and Electron Vite modes may inline `OPENAI_API_KEY` from local
  environment files into renderer JavaScript. Production web mode excludes it.
  Never package, publish, or distribute a developer key.
- Portable archives are not encrypted and contain original project-source
  bytes. Treat them as sensitive user data.
- Local `.env*` files, real API keys, real workspace data, and workspace exports
  must not be committed or used as test fixtures.
- Browser persistence is origin-scoped. Changing scheme, host, or port selects
  a different browser workspace even when the path is unchanged.
- Absolute backup destination paths stay in the Electron main process. IPC and
  archive paths must reject traversal and unexpected records.

Privacy and backup warnings in `README.md` are part of the public contract and
must change whenever these behaviors change.

## Failure And Recovery Summary

| Failure | Required outcome |
| --- | --- |
| Workspace load or complete-generation validation fails | Do not enable writes or replace data with defaults; report the load error. |
| Save fails | Keep the newest queued version, retry on the bounded schedule, and expose persistent failure state. |
| Writer revision becomes stale | Reject the write and reload/coordinate instead of overwriting. |
| Response is stopped or stream fails | Resume a dropped or silent background stream from its last event while the request is still owned; otherwise retain useful partial output, cancel the background response on stop, clear request ownership at the correct boundary, and ignore late events. |
| Persisted request is interrupted by restart | The writer retrieves the run by its saved ID and enables Stop. Missing IDs become retryable failures. |
| Optional API capability is rejected | Retry only the explicitly supported safe fallback; do not retry ambiguous failures. |
| Expected project source context is unavailable | Block the request unless the user explicitly overrides one request; keep project instructions. |
| Source upload/index is interrupted or fails | Persist a retryable or terminal source state, reconcile on project open, and never report uncommitted local bytes as ready. |
| Source/project remote deletion fails | Retain the cleanup tombstone and visible Retry state; treat `404` as confirmed deletion. |
| API-key cleanup cannot authenticate | Keep the old key active, block the switch, and show dashboard-cleanup guidance plus resource IDs. |
| Indexed usage crosses 900 MiB | Delete the newly uploaded underlying File and reject that searchable index. |
| Generated-file caching fails | Keep remote metadata and the completed answer. |
| New local generation is incomplete | Continue with the newest older complete generation as a unit. |
| Archive validation, recovery creation, staging, or commit fails | Publish no partial restore or merge and preserve the prior valid undo point. |
| Scheduled backup fails | Preserve existing valid backups, report the error, and retry later; close-time failure keeps Electron open. |
| Managed backup write fails | Remove only the unique partial (and the target file if copy-to-final write or final read-back fails); never alter unrelated files. |

## Acceptance Criteria And Traceability

The following tests are the executable contracts for this specification:

| Area | Primary contracts |
| --- | --- |
| App startup and PWA theme metadata, request routing, latest-message edit/resend, regenerate/retry, stop/failure, pending recovery, project creation/defaults/instruction snapshots/source override/permanent deletion, destructive races, generated-file caching, merge UI, and close flushing | [App.integration.test.tsx](../App.integration.test.tsx) |
| Responses payloads, project context/File Search/analysis Files/file citations, model/tool normalization, attachments, streaming terminal output, dropped-stream resumption, cancellation, fallback behavior, titles, history, and generated files | [services/openaiService.generate.test.ts](../services/openaiService.generate.test.ts) |
| Citation marker, annotation, source ordering, deduplication, and cleanup behavior | [services/openaiService.test.ts](../services/openaiService.test.ts) |
| Persisted runtime schema, bounds, IDs, and references | [services/workspaceSchema.test.ts](../services/workspaceSchema.test.ts) |
| Immutable schema-v5 generations, unsupported-format refusal, project blob union and double-generation deletion, whole-generation fallback, stale writers, pinning, staged-blob protection during concurrent garbage collection, replacement, recovery/undo, and retired-store refusal | [services/storage.integration.test.ts](../services/storage.integration.test.ts) and [services/workspaceGenerationStore.test.ts](../services/workspaceGenerationStore.test.ts) |
| ZIP creation, project/source binary round trip, v3-only validation, remote-registry exclusion, strict/adversarial validation, legacy rejection, and digest checks | [services/workspaceArchive.test.ts](../services/workspaceArchive.test.ts) |
| Chat/project ordering and reuse, project/source/membership/citation collision remapping, instruction reuse, blob selection, and limits | [services/workspaceMerge.test.ts](../services/workspaceMerge.test.ts) |
| Project source routing/limits, operation ownership, pre-read busy state, workspace replacement exclusion, and File/vector-store upload, indexing, usage rollback, reconciliation, error classification, deletion order, and durable cleanup | [utils/projectSources.test.ts](../utils/projectSources.test.ts), [services/projectOperationOwner.test.ts](../services/projectOperationOwner.test.ts), [services/projectSourceService.test.ts](../services/projectSourceService.test.ts), and [App.integration.test.tsx](../App.integration.test.tsx) |
| Project home source/status/destructive UI, sidebar hierarchy/icons/search/staged key controls, and project chat breadcrumbs | [components/ProjectHome.test.tsx](../components/ProjectHome.test.tsx), [components/Sidebar.test.tsx](../components/Sidebar.test.tsx), and [components/ChatArea.test.tsx](../components/ChatArea.test.tsx) |
| Model catalog defaults and picker order, saved-configuration upgrades and reasoning fallbacks, prompt-caching and Web Search option normalization, and the chat settings panel (prompt caching switch, Web Search disclosure, model-specific reasoning, inline instruction management) | [constants.test.ts](../constants.test.ts) and [components/ConfigPanel.test.tsx](../components/ConfigPanel.test.tsx) |
| Attachment format/MIME/size validation, per-session draft isolation and restoration, chat-deletion confirmation, Markdown transcript export, citation URL safety, and atomic stream-state checkpoints | [utils/attachmentValidation.test.ts](../utils/attachmentValidation.test.ts), [utils/chatDrafts.test.ts](../utils/chatDrafts.test.ts), [utils/chatDeletion.test.ts](../utils/chatDeletion.test.ts), [utils/conversationExport.test.ts](../utils/conversationExport.test.ts), [utils/sourceUrls.test.ts](../utils/sourceUrls.test.ts), and [services/responseStreamState.test.ts](../services/responseStreamState.test.ts) |
| Daily eligibility, destination read-back, fallback cleanup, close failure, corruption handling, and three-valid-file retention | [services/backupScheduler.test.ts](../services/backupScheduler.test.ts) and [services/backupDestination.test.ts](../services/backupDestination.test.ts) |
| Save versioning, retry, flush, cross-tab coordination, operation ownership, and destructive serialization | [saveQueue.test.ts](../services/saveQueue.test.ts), [workspaceSync.test.ts](../services/workspaceSync.test.ts), [operationRegistry.test.ts](../services/operationRegistry.test.ts), and [serializedOperationQueue.test.ts](../services/serializedOperationQueue.test.ts) |
| Electron navigation, window isolation, CSP, development-server verification, preload bridge contract, close coordination, managed IPC, streamed file publication, and partial cleanup | [urlPolicy.test.js](../electron/urlPolicy.test.js), [csp.test.js](../electron/csp.test.js), [devServer.test.js](../electron/devServer.test.js), [main.test.js](../electron/main.test.js), [preload.test.ts](../electron/preload.test.ts), and [backupFiles.test.js](../electron/backupFiles.test.js) |
| Web/Electron base paths, HTML CSP, PWA navigation/manifest caching, and production secret exclusion | [buildPolicy.test.ts](../buildPolicy.test.ts) |

Use this table to select tests for affected contracts, not as a checklist for
every change. [AGENTS.md](../AGENTS.md#definition-of-done) owns completion rules;
[CODEX_TESTING.md](../CODEX_TESTING.md) owns commands and platform verification.
Documentation-only edits need link/path/command and diff checks. Code changes
need evidence proportional to the affected behavior; mocked tests do not prove
browser/PWA, native Electron, or real file-picker behavior.

## Known Limitations And Unresolved Status

- The API key is locally persisted without application-level encryption, and
  development/Electron environment keys can be compiled into renderer code.
- Portable archives are unencrypted and can expose conversation and file data.
- The installed PWA shell does not make model requests work offline.
- A crash before the first response ID is saved can leave a running response
  unreachable. Recovery also depends on the stored response remaining
  accessible with the configured API key.
- Browser workspaces are origin-scoped, and automatic folder backup depends on
  File System Access support and renewed permission.
- Remote generated files can expire before local caching succeeds.
- Project source indexing and cleanup require the matching API key and network;
  unresolved cleanup can continue to incur OpenAI storage cost until confirmed.
- The 900 MiB app-managed ceiling is not an account quota or a free-tier
  guarantee because other vector stores also count toward OpenAI billing.
- Legacy JSON exports are deliberately unsupported.
- Chat deletion has no undo, and workspace mutation undo is single-use and
  limited to the latest successful restore or merge.
- Project deletion has no undo and does not erase previously exported ZIP
  backups.

No other unfinished or approved-but-unimplemented behavior is represented in
this specification.
