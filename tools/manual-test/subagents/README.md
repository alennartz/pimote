# Subagents cross-repository smoke

`run.mjs` runs the real my-pi subagents extension inside a real Pimote server. A scripted model drives every session. The smoke checks that subagent cards built from live events equal the cards in a fresh `full_resync`. It is not part of CI.

## Run

1. Build Pimote. The server loads `server/dist`, `shared/dist`, and the SDK build:

   ```sh
   npm run build:shared && npm run build --workspace=@pimote/sdk && npm run build --workspace=@pimote/server
   ```

2. Prepare my-pi. Install its dependencies and link the local SDK:

   ```sh
   cd "$MY_PI_PATH" && npm install && npm run link:pimote-sdk
   ```

3. Run from the Pimote repository root:

   ```sh
   MY_PI_PATH=$HOME/repos/my-pi node tools/manual-test/subagents/run.mjs
   ```

The script prints one `PASS` or `FAIL` line per journey, with the card kinds it compared at each checkpoint. It exits with `0` when every journey passes, `1` when a journey fails, and `2` when a precondition is missing. On failure it prints the end of the server log.

Environment variables:

| Variable           | Effect                                               |
| ------------------ | ---------------------------------------------------- |
| `MY_PI_PATH`       | Required. Root of the my-pi checkout.                |
| `KEEP_SANDBOX=1`   | Keep the temporary HOME, sessions, and `pimote.log`. |
| `SMOKE_TIMEOUT_MS` | Timeout for each wait. Default `30000`.              |

## Setup

- The script creates a temporary HOME with its own XDG directories, pi agent directory, and Pimote config. The server listens on a random port.
- The agent directory `settings.json` selects the model `smoke-faux/scripted` and loads two extensions: `faux-model.js` from this directory and `$MY_PI_PATH/extensions/subagents`.
- `faux-model.js` registers the pi-ai faux provider in every root and child session. Each model request posts its context to an HTTP control server in `run.mjs`. The control server picks the reply. It tells a child from a root by the `<subagent_identity>` block, and it reads the journey from the `[Jn]` marker in the first root prompt.
- Gates hold chosen model replies, so the script can stop the system at a known point.
- The script stops the server and deletes the temporary directory on exit, including after a failure or a signal.

## Journeys

| Journey                            | What runs                                                                                                                                  | Checkpoints                                                                                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| J1 blocking send and response      | The root spawns `j1w` and sends a question with `expectResponse`. The child answers through `respond`. A client keeps the child view open. | While the child holds its answer: the send card is `active` in phase `waiting`. After settlement: the send card is `complete` with the response. Root cards and child-view cards equal a fresh snapshot both times.         |
| J2 `await_agents` after settlement | The root spawns two children. Both settle before the root calls `await_agents`.                                                            | The await card is `complete` with both outputs. No completion notices arrive, because the wait consumed them.                                                                                                               |
| J3 completion batch                | The root spawns three children and ends its turn after all three settle.                                                                   | One `subagents` row carries three completion cards.                                                                                                                                                                         |
| J4 reconnect during progress       | The root awaits two children. The live client disconnects. One child settles. The client reconnects with its last cursor.                  | After the reconnect, the await card is `active`, with one child `idle` and one `running`. The reconnected client and a client that stayed connected both equal a fresh snapshot, before and after the second child settles. |
| J5 reopen saved sessions           | The server restarts. A new client reopens every earlier root session from disk and opens the `j1w` view again.                             | The cards equal the settled cards of J1–J4.                                                                                                                                                                                 |
| J6 explicit hold                   | A client holds the child and disconnects with its view open. A second client opens the view and releases the hold.                         | The await stays active with the settled child held after disconnect. Release ends the await with the child's output even though a view remains open. No duplicate completion notice arrives.                                |
