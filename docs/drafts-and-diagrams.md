# HTML drafts and process diagrams

[← Back to the README](../README.md)

## HTML drafts and visual review

![Ticket with a versioned mobile HTML draft preview and its draft ID](ticket-html-draft.png)

Open **Drafts / Entwürfe** in a ticket to view named HTML/CSS mockups. Each screen has immutable source versions, mobile/tablet/desktop widths, light/dark preview modes, a separate preview page, screenshots and review findings. **Approve this version** records the signed-in user's approval independently of the AI's review. Updating a draft creates a new version with neither review nor approval; older versions and their evidence remain accessible.

Agents use these MCP tools (also supported by `batch`):

| Tool | Purpose |
| --- | --- |
| `save_html_draft` | Create a screen with `project_id`, `ticket_id`, `title`, `html`; update with `draft_id` and `expected_version`. |
| `list_html_drafts` | List version metadata, review status and screenshot references. |
| `get_html_draft` | Read the source and preview links for an exact `draft_id` / `version`. |
| `add_draft_screenshot` | Upload an actual browser PNG as raw `png_base64`, with viewport `width`, `height` and `theme`. |
| `review_html_draft` | Record `findings`, `screenshot_ids`, `visually_inspected: true` and `status` (`passed` or `needs_changes`). |

The MCP initialization instructions, tool descriptions and draft results explicitly require agents to **open the saved preview, capture screenshots, and actually inspect the images**. A passing review requires screenshots of the same version in mobile and desktop widths, each in light and dark mode. HTML source inspection or successful automated tests alone do not qualify. Without browser access the review remains pending. The server validates uploaded PNGs and evidence coverage; it cannot independently prove that an agent looked at an image, so explicit attestation and findings remain part of the record. Agents cannot grant user approval through MCP.

Draft results include `previewPath`, `previewUrl` and four `captureUrls`. Set **`PUBLIC_URL`** to the browser-accessible Agentboard origin (e.g. `https://board.example.com`) for remote installations; the default is `http://localhost:${PORT:-3000}` (or the configured `HOST`). Use an authenticated browser session to open these URLs. The capture view renders the same saved content without board controls. Set the browser viewport to the URL's width; increase `height` (up to 12000 CSS pixels) or scroll to inspect long screens. These controls do not change the saved source or version. They do not automatically take screenshots or perform an AI review.

REST equivalents live under `/api/projects/:id/tickets/:ticketId/drafts`: `POST` creates a draft/version, `GET` lists versions, and `/:draftId/versions/:version` provides metadata, `/content`, `/screenshots` (POST), `/screenshots/:screenshotId` (GET) and `/review` (POST). Agent writes require `X-Api-Key`; reads require an agent key or UI session. `/approve` is a separate JSON POST requiring the human UI session. HTML source and PNGs are persisted in SQLite and included in normal database backups. Source is limited to 512 KiB; each version accepts at most 16 PNGs of up to 8 MiB base64, with decoded image limits.

Previews support static HTML and CSS, including data-URL images. The original source is retained; rendering removes scripts, event handlers, navigation, frames and remote image URLs. A sandboxed iframe and Content Security Policy block scripts, network requests, forms and access to Agentboard. Interactive JavaScript prototypes are not supported.

## Process diagrams (simplified BPMN)

An agent can attach the **business process** a ticket describes (not the ticket workflow) as a simplified BPMN diagram. It sends a small structure – lanes (actors such as User, App, Server, AI service), nodes of type `start`, `end`, `task` or `decision`, and flows between node ids – and the board validates, lays out and draws it in swimlanes. Validation requires every node to be reachable from the start, at least two labelled exits per decision, and no flow into a start or out of an end.

| Tool | Purpose |
| --- | --- |
| `save_process_diagram` | Create a diagram with `project_id`, `ticket_id`, `title`, `lanes`, `nodes`, `flows`; save a new immutable version with `diagram_id` and `expected_version`. |
| `list_process_diagrams` | List all diagram versions at a ticket, newest first. |
| `get_process_diagram` | Read one exact `diagram_id` / `version`. |
| `delete_process_diagram` | Remove a diagram and all its versions. |

The board assigns every step a sub-ID (`S1`, `S2`, …) and every flow one (`F1`, `F2`, …). They stay stable across versions as long as the node ids (and the from→to pair of a flow) stay the same; new elements get the next free number. Click a step or arrow to see its sub-ID and **Copy ID** to quote it to an agent. **Show large** opens the diagram over the whole window; the ticket's full-page view (the ⤢ button, remembered per browser) also draws it across the full width. A collapsible text list of all steps and flows serves small screens and screen readers.

REST equivalents live under `/api/projects/:id/tickets/:ticketId/process-diagrams` (`POST` with `X-Api-Key` to save, `GET` to list, `/:diagramId/versions/:version` to read, `DELETE /:diagramId` to remove).

![Process diagram with step S11 selected and its Copy ID button](process-diagram-large.png)
