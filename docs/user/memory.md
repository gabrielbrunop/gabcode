# Memory

Every message you send starts a fresh provider session. The agent knows the project's past from its memory, which GabCode puts at the start of the request.

## Project chat and workers

Each project has one memory and one **project chat**, where you talk to the project. GabCode creates the chat with the project, marked **Project chat** in the sidebar. Every other thread in the project is one of its workers, marked **Worker**, and its header leads back to the chat. Scratch threads have no project, so they have no chat.

- **All work starts there**: New thread actions in a project open its chat.
- **Threads started elsewhere**: Threads started from the command line, scheduled tasks or webhooks are workers of the chat too, and their work joins the project's memory.
- **Workers**: The project chat answers questions itself and gives longer work (code changes, builds and tests, long investigations) to workers. A worker starts from the project's memory and reports back to the chat, so the chat stays free while it runs.
- **Workers on other machines**: The project chat can hand a task to a [linked machine](remote-access.md). That worker reads and writes the project's memory on the chat's machine, so the linked machine needs a link back to it.
- **In the sidebar**: The project chat leads its project's threads, and its workers sit indented under it, newest first. The whole project moves up with its latest activity.
- **The chat stays in the list**: The project chat can't be settled, snoozed or archived. Settle or archive its workers instead.
- **The chat stays put**: The project chat can't be moved to another machine, because its memory stays where it is.

## What a request carries

- **Pins**: Instructions you keep in sight, word for word. Pins for every project come first, then the project's own.
- **Memory view**: The project's whole history as summary lines. Old entries share a line, recent ones each have their own.
- **Recent window**: Your latest exchanges, word for word.
- **Your message.**

Agents can open any summary line to read what it covers, and search the project's history. What they open lasts for that turn.

## Pins

- **Pin a message**: Open the **Memory** menu on one of your messages and choose **Pin for this project** or **Pin for every project**.
- **Suggestions**: GabCode reads your messages for lasting instructions and lists them under **Settings → Memory → Suggested**. Nothing changes until you accept.
- **Unused pins**: A pin unused for 30 days is shown to agents by its title only, and one unused for a year is archived.

## Removing things from memory

- **A message**: Choose **Remove from memory** in its **Memory** menu. Its text is overwritten in memory and in the chat.
- **A thread**: Choose **Remove from memory…** in the thread's menu.
- **Secrets**: Text that looks like a password or key is listed under **Settings → Memory → Possible secrets**. Redacting removes only that text.

Removal cannot be undone.

## Settings

In **Settings → Memory → How memory works**:

- **Summary model**: Writes the summary lines. A cheap, fast model is enough.
- **View size**: How much summary every request carries. When the view grows past it, old lines merge until it is half as big.
- **Recent window**: How much of the latest conversation is sent word for word.
