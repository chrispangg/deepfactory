# DeepFactory interface design

Simple and Advanced share one visual language. Change what is visible at once, where actions live and how much space the conversation gets. Keep the same vocabulary, controls, permissions and underlying state.

## Shared foundations

| Element | Choice |
| --- | --- |
| Typography | Geist (`font-sans`) for navigation, titles and conversation. IBM Plex Mono (`font-mono`) for code, file names, IDs, counts, timestamps and compact controls. Jersey 15 (`font-display`) for the wordmark and existing display headings. |
| Hierarchy | Simple list titles are 22px on phones and 26px from `sm` up, semibold and tightly tracked. Use 14–15px for primary text and 12–13px for supporting details. |
| Surfaces | `background` and `foreground` pair paper (`#f5f5f5`) with ink (`#0a0a0a`). Dark mode reverses them. Separate rows with a thin `border`. Use `card` and `muted` for input, selection and feedback. |
| Actions | Use [Button](apps/web/src/components/ui/button.tsx) variants. Give the main action the strongest contrast. Use `signal` (`#ff4b2b`) for the active underline, focus, creation and decisions. Use `signal-text` for readable text in either theme. |
| Status | Use `status-ok`, `status-warn` and `status-fail` with a label or accessible icon. Keep additions and deletions on the diff tokens. |
| Components | Reuse the brand mark, Lucide icons, dialogs, menus, [Composer](apps/web/src/components/composer.tsx) and [ApprovalList](apps/web/src/components/approval-list.tsx). Keep the existing small radii (`rounded-md` is 6px) and visible keyboard focus. |
| Spacing | Work in 4px steps. Start with 16px phone gutters. Center lists at up to `60rem`. Align each conversation and its composer at up to `44rem`. |

Use the [theme tokens](apps/web/src/app/globals.css) in components. The values here are for reference. Change fonts, colors and [shared controls](apps/web/src/components/ui/) at their source so both views inherit them.

## What each view shows

| Surface | Simple | Advanced |
| --- | --- | --- |
| Runs | Lead with the inbox. Show the next action, then reveal the launch form or approval question on request. | Keep the launch form, grouped progress, agent labels and Runs sidebar in view. |
| Chat | Give the title, status and conversation priority. Keep session switching, changes and a path to details close by. | Keep more diagnostics and a resizable review pane beside the reader when space permits. |
| Factory Manager | Lead with the private conversation. Keep waiting approvals one tap away and show one work panel at a time. | Keep the saved tabs, splits and pane widths. |
| Tasks and Library | Use a short list with a clear title and one creation action. Open an item to see its controls. | Keep the task board, document folders and panel tools available side by side. |

Use [WorkspaceHeading](apps/web/src/components/workspace-heading.tsx) for list titles and [MessageSpeaker](apps/web/src/components/message-speaker.tsx) for names and times in a conversation.

Use [the workspace preference](apps/web/src/components/workspace-view.tsx) to choose the layout. Both views consume the same run list, events and actions. Workflows and Blueprints use the same session list, timeline and map. Switching views should keep the selected run, worker, draft and review scope. Reveal the full question before approval and keep it tied to the reviewed branch.

## Check a change

- Compare the same run in both views, in light and dark. Check phone portrait and landscape, a touch tablet and a wide desktop.
- Try a long title, several pending decisions and an unsent draft. Check that the next action is reachable without sideways page scrolling.
- Verify keyboard navigation, focus on return, screen reader labels and read-only access. Give swipe actions a button equivalent.

See [the Control Plane guide](apps/web/content/docs/developers/extending-control-plane.mdx) for implementation boundaries and [the architecture document](docs/DESIGN.md) for runtime design.
