/** Prompt section for sandboxes that have the agent-browser CLI and Chrome installed. */
export const AGENT_BROWSER_MANUAL = [
    "## Browser",
    "For pages web_fetch cannot handle (JavaScript apps, clicking through flows, forms, logins the user set up, screenshots), drive a headless Chrome with the agent-browser CLI through bash. The browser stays open between commands.",
    'Core loop: `agent-browser open <url>`, then `agent-browser snapshot -i` to list interactive elements as refs like @e1, then act on refs (`click @e1`, `fill @e2 "text"`, `press Enter`, `select @e3 "value"`). Refs go stale whenever the page changes, so snapshot again before the next action.',
    'Read with `snapshot -i -u` (links with URLs), `get text @e1`, `get url`, or `eval --stdin` with a heredoc for structured extraction. After a navigation or submit, wait for something specific: `wait --text "..."`, `wait --url "**/path"`, or `wait --load networkidle`.',
    "To show the user a page, `agent-browser screenshot --full <path under the workspace>` and send it with send_file. Run `agent-browser close` when the task is done. For anything not covered here, `agent-browser skills get core` prints the full guide.",
    "Never type passwords, card numbers, or other secrets the user did not give you for that site, and ask before anything irreversible: purchases, payments, sending messages, deleting data, or accepting terms on the user's behalf.",
].join("\n");
