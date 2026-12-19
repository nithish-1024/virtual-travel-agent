# Virtual Travel Agent · Trip Replay

Trip Replay turns fresh group chat into a checked itinerary covering transport, a transfer, a hotel, and a return leg. Qwen via Ollama proposes a source-linked brief. The planner checks constraints and calculates prices. Self-hosted [Hindsight](https://github.com/vectorize-io/hindsight) carries a confirmed travel preference into a fresh trip.

## Run locally

Use Node.js 22.13 or newer (Node 24 LTS recommended). No npm install is required.

1. Start the [open-source Hindsight service](https://hindsight.vectorize.io/) at `http://127.0.0.1:8888`. On Windows with Ubuntu 24.04 in WSL, from the project directory run `wsl.exe -d Ubuntu-24.04 -- bash ./start-hindsight-wsl.sh`.
2. For live chat extraction, start Ollama locally and run `ollama pull qwen3.5:4b-q4_K_M`. A labeled manual brief is available if extraction fails.
3. Run `node trip-replay.mjs` and open [localhost:8770](http://127.0.0.1:8770/).

## See memory change a decision

Use **Try the walkthrough**, or open **Incident Log** and draft and confirm a 35-minute minimum transfer. Open a fresh trip for the same traveler and compare the Bengaluru sample routes. With recall off, the planner can choose the ₹380 Metro with a 20-minute connection. With recall on, it rejects the Metro and can choose the ₹720 airport bus with a 45-minute buffer. Under a ₹600 transfer cap with recall on, neither option qualifies.

## How Hindsight is used

The app calls **retain** only after a traveler confirms a lesson. It saves the normalized preference, not the entire chat. On a fresh trip, **recall** returns evidence for that traveler. The deterministic planner checks the result against budget and accessibility rather than letting the model book anything. An unavailable memory service is reported as an error, not presented as a successful recall.

- `trip-replay.mjs`: HTTP server and Hindsight adapter.
- `trip-replay-group.mjs`: source-linked claims, itinerary rules, and simulated booking approval.
- `trip-replay.html`: trip planner and incident review UI.
- Band Desktop was used for a separate verification pass, not as a runtime dependency.

## Verify

```sh
node --test trip-replay.test.mjs trip-replay-group.test.mjs
# With Hindsight running locally:
node trip-replay.live.mjs
```

Fares, routes, and supplier availability are sample data. Hotel receipts are simulated; no payments or supplier bookings occur. The app binds to loopback only. Demo traveler IDs are not production authentication; do not expose this as a shared service.
