# Memory

Every message you send starts a fresh provider session. The agent knows the project's past from its memory, which GabCode puts at the start of the request.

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
