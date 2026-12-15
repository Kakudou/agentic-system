# Ōtsumi RPG Dice — native OpenCode 2 plugin

This is a **V2 OpenCode local plugin**, just like `mode-router-v2`, **not an MCP server**. The authoritative tiny host-free dice core lives at `plugins/rpg-dice-v2/lib/rpg-dice.js` (plugin-relative [`lib/rpg-dice.js`](./lib/rpg-dice.js)); OpenCode imports it directly, including when loaded through the OpenCode config symlink. Its TypeScript declaration is retained at [`lib/rpg-dice.d.ts`](./lib/rpg-dice.d.ts). There is no process, network call, database, persisted state, or script command during play.


## OpenCode 2

1. Keep this `plugins/rpg-dice-v2` directory next to the mode router and ensure your existing OpenCode V2 plugin loader discovers it.
2. Activate `/mode gamemaster`. The mode-router's `managed_plugins` allowlist enables `kakudou.rpg-dice` **only** for `gamemaster` mode; dev and chatbot fail closed.
3. Agent Fuhyō calls `rpg_dice({ count: 9, sides: 6, purpose: 'Perception + Intuition' })` after obtaining any player-controlled Edge decisions. The plug-in returns JSON in its tool result.

## Output

Example *schema only* — these faces are illustrative, NOT a real invocation receipt:

```json
{"receipt":"roll-abc0123400ffbeef","notation":"4d6","purpose":"Stealth + Agility","faces":[1,5,2,6],"total":14,"ones":1,"provider":"host-csprng","hits_5_6":2}
```

For a `1d20`, the result also includes `natural`. The plugin never calculates rule-dependent success, opposed roll outcomes, glitches, Edge spending or intrusion costs. Those belong to game-specific Markdown skills, with the receipt in `mechanics.md` and state changes committed by Fuhyō. The receipt ID is unique *with overwhelming probability*, not a cryptographic proof; write it verbatim into the journal alongside faces.

## Security and constraints

- A secure CSPRNG is used: OpenCode calls Node `crypto.randomInt()` to produce unbiased integer dice faces.
- Count 1–200, sides 2–1000, purpose nonempty and ≤120 characters; input and RNG draws validated.
- No dice are rolled if the OpenCode mode bridge fails authentication. An error must never be converted into an invented result.
- No automatic persistence: Fuhyō writes receipts through existing authorized file tools.

## Test

```sh
cd plugins/rpg-dice-v2 && npm test
cd ../mode-router-v2 && npm test
```

`npm test` runs the Node tests in `test/*.test.js` directly against the authoritative local source. The tests exercise the core and mode policy; no full OpenCode host end-to-end invocation was available in this environment.
